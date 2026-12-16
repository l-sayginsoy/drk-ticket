import React, { useState, useEffect, useRef, useMemo } from 'react';
import MicButton from './MicButton';
import Sprechfeld, { springeZuFeld, type SprachVorschlag } from './Sprechfeld';
import { adressenZumNamen, melderVorschlaege, type BekannterMelder } from '../utils/melderVorschlaege';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { Ticket, Priority, Role, User, AppSettings, Status } from '../types';
import { PlusIcon } from './icons/PlusIcon';
import { SearchIcon } from './icons/SearchIcon';
import { UserIcon } from './icons/UserIcon';
import { CameraIcon } from './icons/CameraIcon';
import { XIcon } from './icons/XIcon';
import { ArrowLeftIcon } from './icons/ArrowLeftIcon';
import { KeyIcon } from './icons/KeyIcon';
import { CheckBadgeIcon } from './icons/CheckBadgeIcon';
import ModernDashboard from './ModernDashboard';

const CalendarIcon = ({ size = 24 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
    <line x1="16" y1="2" x2="16" y2="6"></line>
    <line x1="8" y1="2" x2="8" y2="6"></line>
    <line x1="3" y1="10" x2="21" y2="10"></line>
  </svg>
);

const LOCAL_STORAGE_KEY = 'facility-management-tickets';
const DRAFT_STORAGE_KEY = 'facility-management-ticket-draft';
const REPORTER_PROFILE_KEY = 'facility-management-reporter-profile';

type PortalView = 'menu' | 'erfassen' | 'pruefen' | 'status-result' | 'success' | 'techniker-login' | 'admin-login' | 'login-selection';

interface PortalProps {
  appSettings: AppSettings;
  /** Anmeldung per Firebase Auth; liefert eine Fehlermeldung oder null bei Erfolg */
  onLogin: (name: string, password: string, kind: 'staff' | 'admin') => Promise<string | null>;
  locations: string[];
  onAddTicket: (newTicket: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority }) => Promise<string>;
  onUpdateTicket: (ticket: Ticket, original?: Ticket) => Promise<Ticket | null>;
  /** Namen der aktiven Service-Team-Mitglieder für die Auswahlliste (aus dem öffentlichen Dokument) */
  staffLoginNames: string[];
  /** true, wenn Firebase/Init abgeschlossen – für Deep-Link ?ticket= aus E-Mail */
  dataReady: boolean;
}

const formatNote = (note: string) => {
    const noteRegex = /^(.*)\s\((.*)\s(?:am\s)?(\d{1,2}\.\d{1,2}\.\d{2,4}),?\s(\d{2}:\d{2})(?::\d{2})?\)$/;
    const match = note.match(noteRegex);
    if (match) {
        const [, mainText, user, dateStr, time] = match;
        const [day, month, year] = dateStr.split('.');
        const formattedDate = `${day.padStart(2, '0')}.${month.padStart(2, '0')}.${year.slice(-2)}`;
        const metaText = `(${user} ${formattedDate} ${time})`;
        return <><span className="note-main-text">{mainText}</span><span className="note-meta">{metaText}</span></>;
    }
    return <span className="note-main-text">{note}</span>;
};

const getSuggestedDueDate = (priority: Priority, rules: Record<Priority, number>): string => {
    const date = new Date();
    const daysToAdd = rules[priority] || 7; // Default to 7 days if rule not found
    date.setDate(date.getDate() + daysToAdd);
    return date.toISOString().split('T')[0];
};

const compressImage = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = (event) => {
            const img = new Image();
            img.src = event.target?.result as string;
            img.onload = () => {
                const canvas = document.createElement('canvas');
                const MAX_LONG_EDGE = 600;
                let { width, height } = img;
                if (width > height) {
                    if (width > MAX_LONG_EDGE) {
                        height *= MAX_LONG_EDGE / width;
                        width = MAX_LONG_EDGE;
                    }
                } else {
                    if (height > MAX_LONG_EDGE) {
                        width *= MAX_LONG_EDGE / height;
                        height = MAX_LONG_EDGE;
                    }
                }
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) return reject(new Error('Canvas context not available'));
                ctx.drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL('image/jpeg', 0.4));
            };
            img.onerror = reject;
        };
        reader.onerror = reject;
    });
};

const NewTicketForm: React.FC<{
    locations: string[];
    onAddTicket: (newTicket: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority }) => Promise<string>;
    setView: (view: PortalView) => void;
    setNewlyCreatedTicketId: (id: string) => void;
    appSettings: AppSettings;
}> = ({ locations, onAddTicket, setView, setNewlyCreatedTicketId, appSettings }) => {
    const [formState, setFormState] = useState({
        reporter: '', reporter_email: '', area: '', location: '', title: '',
        description: '', wunschTermin: '', categoryId: '',
        photos: [] as string[]
    });

    const [errors, setErrors] = useState<Record<string, string>>({});

    // Vorschläge bekannter Melder dieses Geräts, ab dem ersten Buchstaben im Namens- und im E-Mail-Feld
    const [vorschlaege, setVorschlaege] = useState<{ feld: 'name' | 'email'; liste: BekannterMelder[] } | null>(null);

    const getKnownReporters = (): BekannterMelder[] => {
        try {
            const list = JSON.parse(localStorage.getItem(REPORTER_PROFILE_KEY) || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) { return []; }
    };
    const bekannte = useMemo(getKnownReporters, []);

    const handleReporterInput = (value: string) => {
        // E-Mail nur über Vorschlag-Auswahl setzen – beim manuellen Tippen immer leeren
        setFormState(p => ({ ...p, reporter: value, reporter_email: '' }));
        setVorschlaege({ feld: 'name', liste: melderVorschlaege(bekannte, value, 'name') });
    };

    const handleEmailInput = (value: string) => {
        setFormState(p => ({ ...p, reporter_email: value }));
        setVorschlaege({ feld: 'email', liste: melderVorschlaege(bekannte, value, 'email') });
    };

    const selectReporterSuggestion = (r: BekannterMelder) => {
        // Im E-Mail-Feld bleibt ein schon eingetragener Name stehen
        const nurEmail = vorschlaege?.feld === 'email';
        setFormState(p => ({ ...p, reporter: nurEmail && p.reporter.trim() ? p.reporter : r.reporter, reporter_email: r.reporter_email }));
        setVorschlaege(null);
    };

    const vorschlagListe = (feld: 'name' | 'email') => vorschlaege?.feld === feld && vorschlaege.liste.length > 0 && (
        <ul className="melder-vorschlaege">
            {vorschlaege.liste.map(r => (
                // onMouseDown statt onClick: kommt vor dem onBlur, das die Liste schließt
                <li key={`${r.reporter}|${r.reporter_email}`} onMouseDown={() => selectReporterSuggestion(r)}>
                    <div className="mv-name">{r.reporter}</div>
                    <div className="mv-mail">{r.reporter_email}</div>
                </li>
            ))}
        </ul>
    );
    const schliesseVorschlaege = () => setTimeout(() => setVorschlaege(null), 200);

    // Adresse zum eingetragenen Namen: nur anbieten, nie selbst eintragen
    const passendeAdressen = formState.reporter_email.trim() ? [] : adressenZumNamen(bekannte, formState.reporter);

    const [spracheLaeuft, setSpracheLaeuft] = useState(false);

    // Was das Sprechfeld zuletzt eingetragen hat. Nur das darf es ersetzen, von Hand Eingetragenes bleibt stehen.
    const ausSprache = useRef({ reporter: '', area: '', location: '', title: '', description: '' });

    /** KI-Vorschlag ins Formular. Leere Felder der KI ändern nichts. Die E-Mail-Adresse setzt die KI nie. */
    const uebernehmeSprache = (v: SprachVorschlag) => {
        const alt = ausSprache.current;
        const neu = { reporter: v.name, area: locations.includes(v.standort) ? v.standort : '', location: v.stelle, title: v.betreff, description: v.beschreibung };
        const felder = Object.keys(neu) as (keyof typeof neu)[];
        ausSprache.current = { ...alt, ...Object.fromEntries(felder.filter(k => neu[k]).map(k => [k, neu[k]])) };
        setErrors({});
        setOffeneZeigen(true);
        setFormState(p => {
            const n = { ...p };
            felder.forEach(k => { if (neu[k] && (!p[k].trim() || p[k] === alt[k])) n[k] = neu[k]; });
            if (n.reporter !== p.reporter && p.reporter.trim()) n.reporter_email = ''; // andere Person → alte Adresse passt nicht mehr
            return n;
        });
    };

    /** KI ausgefallen: gesprochener Text kommt in die Beschreibung, Getipptes bleibt stehen. */
    const uebernehmeNurText = (text: string) => {
        const alt = ausSprache.current.description;
        ausSprache.current = { ...ausSprache.current, description: text };
        setOffeneZeigen(true);
        setFormState(p => ({
            ...p,
            description: !p.description.trim() || p.description === alt ? text
                : p.description.includes(text) ? p.description : `${p.description.trim()}\n${text}`,
        }));
    };

    const fileInputRef = useRef<HTMLInputElement>(null);
    const cameraInputRef = useRef<HTMLInputElement>(null);
    const dateInputRef = useRef<HTMLInputElement>(null);


    const photoRules = useMemo(() => {
        const recommended = ['Wäscherei', 'Küche', 'Haustechnik', 'Brandschutz', 'Sicherheit'];
        if (recommended.includes(formState.area)) return { mode: 'recommended', text: '' };
        return { mode: 'optional', text: '' };
    }, [formState.area]);

    /** Was im Formular gerade noch fehlt oder nicht stimmt */
    const pruefeFormular = () => {
        const newErrors: Record<string, string> = {};
        if (!formState.area) newErrors.area = 'Standort ist ein Pflichtfeld.';
        if (formState.title.length < 6) newErrors.title = 'Betreff muss mindestens 6 Zeichen lang sein.';
        if (!formState.location.trim()) newErrors.location = 'Raum / Bereich ist ein Pflichtfeld.';
        if (!formState.description.trim()) newErrors.description = 'Beschreibung ist ein Pflichtfeld.';
        if (formState.reporter.trim().length < 5) newErrors.reporter = 'Name muss mindestens 5 Zeichen lang sein.';
        if (!formState.reporter_email?.trim()) newErrors.reporter_email = 'E-Mail-Adresse ist ein Pflichtfeld.';
        else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formState.reporter_email.trim())) newErrors.reporter_email = 'Bitte eine gültige E-Mail-Adresse eingeben.';
        return newErrors;
    };
    const offen = pruefeFormular();
    // Roter Rahmen erst nach dem Sprechen oder nach einem Sendeversuch, nicht schon im leeren Formular
    const [offeneZeigen, setOffeneZeigen] = useState(false);
    const rahmen = (feld: string) => ({ id: `feld-${feld}`, 'aria-invalid': offeneZeigen && !!offen[feld] });
    const fehlerText = (feld: string) => errors[feld] && offen[feld] && <span className="error-text">{offen[feld]}</span>;

    const validate = () => {
        const newErrors = pruefeFormular();
        setOffeneZeigen(true);
        setErrors(newErrors);
        const erstes = ['area', 'location', 'title', 'description', 'reporter', 'reporter_email'].find(k => newErrors[k]);
        if (erstes) springeZuFeld(`feld-${erstes}`);
        return Object.keys(newErrors).length === 0;
    };

    const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;
        const file = files[0];
        if (formState.photos.length >= 3) {
            alert("Maximal 3 Fotos erlaubt."); return;
        }
        if (file.size > 10 * 1024 * 1024) {
            alert("Datei ist zu groß."); return;
        }

        try {
            const compressedDataUrl = await compressImage(file);
            if (compressedDataUrl.length > 4 * 1024 * 1024) {
                 alert("Komprimiertes Bild ist zu groß (max 4MB)."); return;
            }
            setFormState(prev => ({ ...prev, photos: [...prev.photos, compressedDataUrl] }));
        } catch (error) {
            console.error("Fehler bei der Bildkomprimierung:", error);
            alert("Fehler bei der Bildverarbeitung.");
        }
    };
    
    const handleRemovePhoto = (index: number) => {
        setFormState(prev => ({ ...prev, photos: prev.photos.filter((_, i) => i !== index) }));
    };

    const [saving, setSaving] = useState(false);
    const handleSubmit = async () => {
        if (saving || spracheLaeuft) return;
        if (!validate()) return;
        const formattedWunschTermin = formState.wunschTermin
            ? formState.wunschTermin.split('-').reverse().join('.')
            : undefined;

        setSaving(true);
        const newTicketId = await onAddTicket({
            ticketType: 'reactive',
            title: formState.title, area: formState.area, location: formState.location,
            reporter: formState.reporter, reporter_email: formState.reporter_email, dueDate: '', // Will be auto-calculated
            technician: 'N/A',
            description: formState.description,
            categoryId: formState.categoryId || '',
            wunschTermin: formattedWunschTermin, photos: formState.photos, notes: [],
        });

        setSaving(false);
        if (!newTicketId) { alert('Die Meldung wurde nicht gespeichert. Bitte erneut versuchen.'); return; }
        setNewlyCreatedTicketId(newTicketId);
        // Reporter zur lokalen Autocomplete-Liste hinzufügen (kein Duplikat)
        try {
            const entry = { reporter: formState.reporter.trim(), reporter_email: formState.reporter_email.trim() };
            const list = getKnownReporters().filter(r => r.reporter.toLowerCase() !== entry.reporter.toLowerCase());
            localStorage.setItem(REPORTER_PROFILE_KEY, JSON.stringify([entry, ...list].slice(0, 100)));
        } catch (e) { /* ignorieren */ }
        // Formular sofort leeren und Draft entfernen (verhindert dass useEffect den alten Stand nochmal speichert)
        const emptyForm = { reporter: '', reporter_email: '', area: '', location: '', title: '', description: '', wunschTermin: '', categoryId: '', photos: [] as string[] };
        setFormState(emptyForm);
        localStorage.removeItem(DRAFT_STORAGE_KEY);
        setView('success');
    };
    
    return (
        <>
            <div className="modern-form-header">
                <button type="button" className="back-btn-white" onClick={() => setView('menu')}><ArrowLeftIcon /></button>
                <h2>Meldung<br/>erstellen</h2>
                <div className="header-spacer-small" />
            </div>
            <div className="portal-form">
                <Sprechfeld
                    onVorschlag={uebernehmeSprache}
                    onAusfall={uebernehmeNurText}
                    onBusy={setSpracheLaeuft}
                    angaben={[
                        { label: 'Name', wert: formState.reporter, feldId: 'feld-reporter' },
                        { label: 'Standort', wert: formState.area, feldId: 'feld-area' },
                        { label: 'Raum / Bereich', wert: formState.location, feldId: 'feld-location' },
                        { label: 'Betreff', wert: formState.title, feldId: 'feld-title' },
                        { label: 'Beschreibung', wert: formState.description, feldId: 'feld-description' },
                        { label: 'E-Mail', wert: formState.reporter_email, feldId: 'feld-reporter_email' },
                    ]}
                />
                <p style={{ margin: '0 0 1rem', fontSize: '0.95rem', color: 'var(--text-secondary)', textAlign: 'center' }}>
                    Bitte wählen Sie den betroffenen Standort
                </p>
                <div className="form-group">
                    <label>Standort*</label>
                    <select {...rahmen('area')} value={formState.area} onChange={e => setFormState(p => ({...p, area: e.target.value}))}>
                        <option value="" disabled>Bitte wählen...</option>
                        {locations.map(a => <option key={a} value={a}>{a}</option>)}
                    </select>
                    {fehlerText('area')}
                </div>
                 <div className="form-group">
                    <label>Raum / Bereich*</label>
                    <input {...rahmen('location')} type="text" placeholder="z.B. Zimmer 100" value={formState.location} onChange={e => setFormState(p => ({...p, location: e.target.value}))} />
                    {fehlerText('location')}
                </div>
                <div className="form-group">
                    <label>Betreff*</label>
                    <input {...rahmen('title')} type="text" placeholder="Worum geht es?" value={formState.title} onChange={e => setFormState(p => ({...p, title: e.target.value}))} />
                    {fehlerText('title')}
                </div>
                <div className="form-group">
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      Beschreibung*
                      <MicButton value={formState.description} onChange={v => setFormState(p => ({ ...p, description: v }))} title="Per Sprache eingeben" />
                    </label>
                    <textarea {...rahmen('description')} placeholder="Bitte so genau wie möglich beschreiben." rows={5} value={formState.description} onChange={e => setFormState(p => ({...p, description: e.target.value}))}></textarea>
                    {fehlerText('description')}
                </div>
                 {appSettings.ticketCategories && appSettings.ticketCategories.length > 0 && (
                    <div className="form-group">
                        <label>Kategorie (optional)</label>
                        <select value={formState.categoryId || ''} onChange={e => setFormState(p => ({...p, categoryId: e.target.value}))}>
                            <option value="">Bitte wählen...</option>
                            {appSettings.ticketCategories.map(c => (
                                <option key={c.id} value={c.id}>{c.name}</option>
                            ))}
                        </select>
                    </div>
                )}
                <div className="form-group">
                    <label>Foto hinzufügen {photoRules.mode !== 'optional' && '*'}</label>
                    <div className="photo-upload-area">
                        {formState.photos.map((photo, index) => (
                            <div key={index} className="photo-preview">
                                <img src={photo} alt={`Vorschau ${index + 1}`} />
                                <button className="remove-photo-btn" onClick={() => handleRemovePhoto(index)}><XIcon /></button>
                            </div>
                        ))}
                        {formState.photos.length < 3 && (
                            <div className="photo-buttons">
                                <button className="portal-btn btn-secondary" onClick={() => cameraInputRef.current?.click()}>
                                    <CameraIcon /> Foto aufnehmen
                                </button>
                                <button className="portal-btn btn-secondary" onClick={() => fileInputRef.current?.click()}>
                                    Aus Galerie wählen
                                </button>
                                <input type="file" accept="image/*" ref={fileInputRef} onChange={handleFileChange} style={{ display: 'none' }} />
                                <input type="file" accept="image/*" capture="environment" ref={cameraInputRef} onChange={handleFileChange} style={{ display: 'none' }} />
                            </div>
                        )}
                    </div>
                     {photoRules.text && <span className={`info-text ${photoRules.mode}`}>{photoRules.text}</span>}
                     {errors.photos && <span className="error-text">{errors.photos}</span>}
                </div>
                <div className="form-group" style={{ position: 'relative' }}>
                    <label>Gemeldet von*</label>
                    <input
                        {...rahmen('reporter')}
                        type="text"
                        placeholder="Vor- und Nachname"
                        value={formState.reporter}
                        onChange={e => handleReporterInput(e.target.value)}
                        onBlur={schliesseVorschlaege}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                    />
                    {vorschlagListe('name')}
                    {fehlerText('reporter')}
                </div>
                <div className="form-group" style={{ position: 'relative' }}>
                    <label>E-Mail-Adresse*</label>
                    <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: '0 0 0.5rem' }}>
                        Für automatische Statusupdates zu Ihrer Meldung.
                    </p>
                    <input
                        {...rahmen('reporter_email')}
                        type="email"
                        placeholder="ihre.adresse@beispiel.de"
                        value={formState.reporter_email}
                        onChange={e => handleEmailInput(e.target.value)}
                        onBlur={schliesseVorschlaege}
                        // Eigene Vorschläge nicht mit denen des Browsers überlagern
                        autoComplete={bekannte.length ? 'off' : 'email'}
                        autoCorrect="off"
                        autoCapitalize="off"
                    />
                    {vorschlagListe('email')}
                    {!vorschlaege?.liste.length && passendeAdressen.map(r => (
                        <button type="button" key={r.reporter_email} className="adresse-uebernehmen"
                            onClick={() => setFormState(p => ({ ...p, reporter_email: r.reporter_email }))}>
                            <b>{r.reporter_email}</b> übernehmen
                        </button>
                    ))}
                    {fehlerText('reporter_email')}
                </div>
                 <div className="form-group">
                    <label>Wunsch-Termin (unverbindlich)</label>
                    <div onClick={() => { try { dateInputRef.current?.showPicker(); } catch (e) {} }} style={{ position: 'relative', display: 'flex', alignItems: 'center', width: '100%', background: '#f4f5f8', borderRadius: '12px', border: 'none', padding: '0 1.25rem', height: '52px', cursor: 'pointer' }} className="portal-date-wrapper">
                        <span style={{ color: formState.wunschTermin ? '#1f2937' : '#9ca3af', flex: 1, textAlign: 'left', pointerEvents: 'none', fontSize: '1rem' }}>
                            {formState.wunschTermin ? new Date(formState.wunschTermin).toLocaleDateString('de-DE') : 'Datum wählen...'}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', zIndex: 11 }}>
                            {formState.wunschTermin && (
                                <button 
                                    type="button" 
                                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); setFormState(p => ({...p, wunschTermin: ''})); }}
                                    style={{
                                        background: 'none', border: 'none', color: 'var(--text-muted)',
                                        cursor: 'pointer', padding: '5px', display: 'flex', alignItems: 'center'
                                    }}
                                >
                                    <XIcon style={{ width: '16px', height: '16px' }} />
                                </button>
                            )}
                            <div style={{ color: 'var(--text-muted)', pointerEvents: 'none', display: 'flex', alignItems: 'center' }}>
                                <CalendarIcon size={20} />
                            </div>
                        </div>
                        <input 
                            ref={dateInputRef}
                            type="date" 
                            style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer', zIndex: 10 }}
                            value={formState.wunschTermin} 
                            onClick={(e) => { try { dateInputRef.current?.showPicker(); } catch (err) {} }}
                            onChange={e => setFormState(p => ({...p, wunschTermin: e.target.value}))} 
                        />
                    </div>
                </div>
                <div className="portal-actions">
                    <button className="portal-btn btn-primary" onClick={handleSubmit} disabled={saving || spracheLaeuft} style={{ whiteSpace: 'nowrap' }}>Meldung senden</button>
                </div>
            </div>
        </>
    );
};


const Portal: React.FC<PortalProps> = ({ appSettings, onLogin, locations, onAddTicket, onUpdateTicket, staffLoginNames, dataReady }) => {
  const [view, setView] = useState<PortalView>(() => {
    try {
      return new URLSearchParams(window.location.search).has('ticket') ? 'status-result' : 'menu';
    } catch {
      return 'menu';
    }
  });
  const [ticketIdInput, setTicketIdInput] = useState('');
  const [foundTicket, setFoundTicket] = useState<Ticket | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [newlyCreatedTicketId, setNewlyCreatedTicketId] = useState<string | null>(null);
  const [newNote, setNewNote] = useState('');
  const [noteAdded, setNoteAdded] = useState(false);
  const [loginAttempt, setLoginAttempt] = useState({ name: '', password: '' });
  const [loginError, setLoginError] = useState('');
  const isTicketDeepLink = useRef(false);
  const deepLinkStarted = useRef(false);
  const [deepLinkResolving, setDeepLinkResolving] = useState(false);

  /** Normalisiert eine Ticket-ID: trimmt, Großbuchstaben, entfernt "M-"-Präfix aus Melder-Links. */
  const normalizeTicketId = (raw: string): string => {
    let id = raw.trim().toUpperCase();
    if (id.startsWith('M-')) id = id.substring(2);
    return id;
  };

  /**
   * Findet ein Ticket anhand seiner ID – zuerst im bereits geladenen Speicher (sofort),
   * dann als Fallback direkt aus Firestore. Der Direkt-Abruf ist wichtig, weil
   * (a) abgeschlossene Tickets NICHT live ins Portal geladen werden (nur aktive/Routine) und
   * (b) der Link aus der E-Mail sofort funktionieren muss, ohne auf die Realtime-Listener
   * zu warten. Deshalb braucht der Deep-Link kein `dataReady` mehr abzuwarten.
   */
  const resolveTicketById = async (rawId: string): Promise<Ticket | null> => {
    const id = normalizeTicketId(rawId);
    if (!id) return null;
    for (const coll of ['tickets', 'routine_tickets', 'completed_tickets']) {
      try {
        const snap = await getDoc(doc(db, coll, id));
        if (snap.exists()) return snap.data() as Ticket;
      } catch {
        /* Sammel-Lookup: einzelne Fehlschläge ignorieren, nächste Collection versuchen. */
      }
    }
    return null;
  };

  // Deep-Link aus der E-Mail (?ticket=…): Ticket SOFORT direkt aus Firestore auflösen,
  // unabhängig von den Realtime-Listenern. Kein dauerhaftes "nicht gefunden"-Latch mehr.
  useEffect(() => {
    // Nur einmal pro Mount auflösen. Der Ref-Guard verhindert, dass React-StrictMode
    // (doppeltes Mount/Cleanup im Dev) die Auflösung abbricht – bewusst KEIN
    // cancel-on-cleanup-Flag, das würde den Status-Abruf im StrictMode killen.
    if (deepLinkStarted.current) return;
    const raw = new URLSearchParams(window.location.search).get('ticket')?.trim();
    if (!raw) return;
    deepLinkStarted.current = true;
    isTicketDeepLink.current = true;
    const shown = normalizeTicketId(raw);
    setTicketIdInput(shown);
    setView('status-result');           // kein "Flash" vom Hauptmenü
    setDeepLinkResolving(true);
    // ?ticket= aus der URL entfernen, damit ein Reload nicht erneut springt.
    const path = window.location.pathname || '/';
    window.history.replaceState({}, '', path);
    void (async () => {
      const hit = await resolveTicketById(raw);
      setFoundTicket(hit);
      setSearchError(hit ? null : `Ticket mit der ID "${shown}" wurde nicht gefunden.`);
      setNoteAdded(false);
      setDeepLinkResolving(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Bei Deep-Link (aus E-Mail) Lade-Spinner zeigen, solange das Ticket aufgelöst wird.
  // So sieht der Nutzer keinen "kaputten" Zwischenzustand.
  if (isTicketDeepLink.current && deepLinkResolving) {
    return (
      <div className="portal-container">
        <style>{`
          :root {
            --drk-red: #9d0a0e;
            --drk-red-light: #b30a10;
            --bg-page: #f6f7f9;
            --bg-secondary: #ffffff;
            --bg-tertiary: #f2f3f6;
            --text-primary: #111827;
            --text-muted: rgba(0,0,0,0.65);
            --border: rgba(0,0,0,0.12);
            --shadow-lg: 0 12px 40px rgba(0,0,0,0.12);
            --shadow-md: 0 6px 18px rgba(0,0,0,0.10);
            --accent-success: #198754;
            --accent-danger: #dc3545;
          }
          .portal-container {
            width: 100%;
            min-height: 100dvh;
            display: flex;
            justify-content: center;
            align-items: center;
            background-color: var(--bg-page);
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
            color: var(--text-primary);
            padding: 1rem;
            box-sizing: border-box;
          }
          @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        `}</style>
        <div style={{ textAlign: 'center', background: '#fff', borderRadius: 16, padding: '28px 22px', boxShadow: 'var(--shadow-lg)', border: '1px solid var(--border)', minWidth: 280 }}>
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: '50%',
              border: '4px solid rgba(0,0,0,0.15)',
              borderTopColor: 'var(--drk-red)',
              margin: '0 auto 14px',
              animation: 'spin 0.9s linear infinite',
            }}
          />
          <div style={{ fontWeight: 800, marginBottom: 6 }}>Ticket wird geladen…</div>
          <div style={{ color: 'var(--text-muted)', fontSize: 14 }}>Bitte einen Moment warten.</div>
        </div>
      </div>
    );
  }

  const handleTicketPruefen = async (e: React.FormEvent) => {
    e.preventDefault();
    setSearchError(null);
    setFoundTicket(null);
    setNoteAdded(false);

    const trimmedId = normalizeTicketId(ticketIdInput);
    if (!trimmedId) {
        setSearchError('Bitte geben Sie eine Ticket-ID ein.');
        setView('status-result');
        return;
    }

    setView('status-result');
    setDeepLinkResolving(true);
    // Gleicher Resolver wie beim E-Mail-Link: erst Speicher, dann Firestore direkt
    // (findet so auch abgeschlossene Tickets, die nicht live geladen sind).
    const ticket = await resolveTicketById(trimmedId);
    setFoundTicket(ticket);
    setSearchError(ticket ? null : `Ticket mit der ID "${trimmedId}" wurde nicht gefunden.`);
    setDeepLinkResolving(false);
  };

  const [loginBusy, setLoginBusy] = useState(false);
  // Anmeldung läuft über Firebase Auth (App.tsx handleLogin). Das Passwort verlässt dieses Formular nur Richtung Firebase.
  const doLogin = async (kind: 'staff' | 'admin') => {
      if (loginBusy) return;
      setLoginError('');
      setLoginBusy(true);
      try {
          const error = await onLogin(loginAttempt.name, loginAttempt.password, kind);
          if (error) setLoginError(error);
          else setLoginAttempt({ name: '', password: '' });
      } finally {
          setLoginBusy(false);
      }
  };
  const handleTechnicianLogin = (e: React.FormEvent) => { e.preventDefault(); void doLogin('staff'); };
  const handleAdminLogin = (e: React.FormEvent) => { e.preventDefault(); void doLogin('admin'); };
  
  const handleAddNewNote = async () => {
    if (!newNote.trim() || !foundTicket) return;

    const date = new Date();
    const formattedDate = date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
    const formattedTime = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    
    const noteTextWithMeta = `${newNote.trim()} (Melder am ${formattedDate}, ${formattedTime})`;

    const updatedNotes = [...(foundTicket.notes || []), noteTextWithMeta];
    const updatedTicket = { ...foundTicket, notes: updatedNotes, hasNewNoteFromReporter: true, reporterNoteReadBy: [] };

    const saved = await onUpdateTicket(updatedTicket, foundTicket);
    if (!saved) { alert('Die Änderung wurde nicht gespeichert. Bitte den aktuellen Ticketstand erneut abrufen.'); return; }
    setFoundTicket(saved); // Update local state to show new note immediately
    setNewNote('');
    setNoteAdded(true);
    setTimeout(() => setNoteAdded(false), 3000); // Hide message after 3 seconds
  };

  const handleReopenTicket = async () => {
    if (!foundTicket) return;
    const date = new Date();
    const formattedDate = date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
    const formattedTime = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    
    let noteTextWithMeta = `Ticket durch Melder wiedereröffnet (am ${formattedDate}, ${formattedTime})`;
    if (newNote.trim()) {
        noteTextWithMeta = `Ticket durch Melder wiedereröffnet: "${newNote.trim()}" (am ${formattedDate}, ${formattedTime})`;
    }

    const updatedNotes = [...(foundTicket.notes || []), noteTextWithMeta];
    const updatedTicket = { ...foundTicket, status: Status.InArbeit, notes: updatedNotes, hasNewNoteFromReporter: true, reporterNoteReadBy: [], is_reopened: true };

    const saved = await onUpdateTicket(updatedTicket, foundTicket);
    if (!saved) { alert('Die Änderung wurde nicht gespeichert. Bitte den aktuellen Ticketstand erneut abrufen.'); return; }
    setFoundTicket(saved);
    setNewNote('');
    setNoteAdded(true);
    setTimeout(() => setNoteAdded(false), 3000);
  };


  const resetAndGoToMenu = () => {
      setTicketIdInput(''); setFoundTicket(null); setSearchError(null); setNewlyCreatedTicketId(null); setView('menu');
  };

  const renderContent = () => {
    switch(view) {
      case 'erfassen':
        return (
            <NewTicketForm 
                locations={locations} 
                onAddTicket={onAddTicket} 
                setView={setView} 
                setNewlyCreatedTicketId={setNewlyCreatedTicketId}
                appSettings={appSettings}
            />
        );
      case 'pruefen':
        return (
          <form onSubmit={handleTicketPruefen}>
            <div className="portal-header condensed">
                <button type="button" className="back-btn" onClick={resetAndGoToMenu}><ArrowLeftIcon /></button>
                <h2 className="portal-subtitle">Status prüfen</h2>
                <div className="header-spacer" />
            </div>
            <div className="portal-form centered-form">
                <label>Bitte geben Sie Ihre Ticket-ID ein</label>
                <input type="text" placeholder="Beispiel: 31001" value={ticketIdInput} onChange={e => setTicketIdInput(e.target.value)} />
                 <button type="submit" className="portal-btn btn-primary">Status prüfen</button>
            </div>
          </form>
        );
       case 'techniker-login':
        return (
            <form onSubmit={handleTechnicianLogin}>
                <div className="portal-header condensed">
                    <button type="button" className="back-btn" onClick={resetAndGoToMenu}><ArrowLeftIcon /></button>
                    <h2 className="portal-subtitle">Anmeldung Service-Team</h2>
                    <div className="header-spacer" />
                </div>
                <div className="portal-form">
                     <div className="form-group">
                        <label>Mitarbeiter</label>
                        <select value={loginAttempt.name} onChange={e => { setLoginAttempt(p => ({...p, name: e.target.value})); setLoginError(''); }}>
                            <option value="" disabled>Namen auswählen</option>
                            {staffLoginNames.map(name => (
                                <option key={name} value={name}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div className="form-group">
                        <label>Passwort</label>
                        <input type="password" value={loginAttempt.password} onChange={e => { setLoginAttempt(p => ({...p, password: e.target.value})); setLoginError(''); }}/>
                    </div>
                    {loginError && <p className="error-text" style={{textAlign: 'center'}}>{loginError}</p>}
                </div>
                <div className="portal-actions">
                   <button type="submit" className="portal-btn btn-primary" disabled={loginBusy}>Anmelden</button>
                </div>
            </form>
        );
       case 'admin-login':
        return (
            <form onSubmit={handleAdminLogin}>
                <div className="portal-header condensed">
                    <button type="button" className="back-btn" onClick={resetAndGoToMenu}><ArrowLeftIcon /></button>
                    <h2 className="portal-subtitle">Admin Anmeldung</h2>
                    <div className="header-spacer" />
                </div>
                 <div className="portal-form">
                     <div className="form-group">
                        <label>Benutzername</label>
                        <input type="text" value={loginAttempt.name} onChange={e => { setLoginAttempt(p => ({...p, name: e.target.value})); setLoginError(''); }}/>
                    </div>
                    <div className="form-group">
                        <label>Passwort</label>
                        <input type="password" value={loginAttempt.password} onChange={e => { setLoginAttempt(p => ({...p, password: e.target.value})); setLoginError(''); }}/>
                    </div>
                     {loginError && <p className="error-text" style={{textAlign: 'center'}}>{loginError}</p>}
                </div>
                <div className="portal-actions">
                    <button type="submit" className="portal-btn btn-primary" disabled={loginBusy}>Anmelden</button>
                </div>
            </form>
        );
      case 'status-result':
        return (
            <>
                <div className="portal-header condensed">
                   <button className="back-btn" onClick={() => setView('pruefen')}><ArrowLeftIcon /></button>
                   <h2 className="portal-subtitle">Ticket-Status</h2>
                   <div className="header-spacer" />
                </div>
                <div style={{ overflowY: 'auto', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                    {(!dataReady || deepLinkResolving) ? (
                        <p className="search-result-text">Lade Ticketdaten…</p>
                    ) : searchError ? (
                        <p className="search-result-text error">{searchError}</p>
                    ) : foundTicket && (
                      <>
                      <div className="status-result-box">
                        {/* Ticketnummer oben rechts */}
                        <div className="sr-toprow">
                            <p className="sr-title">{foundTicket.title}</p>
                            <span className="sr-id-chip" style={{ flexShrink: 0, marginTop: '0.2rem' }}>#{foundTicket.id}</span>
                        </div>

                        {/* Sendedatum */}
                        {(foundTicket.entryDate || foundTicket.entryTime) && (
                            <div className="sr-meta">
                                <i className="ti ti-clock" style={{ fontSize: 12 }} />
                                <span>Gesendet am {foundTicket.entryDate || ''}{foundTicket.entryTime ? ` · ${foundTicket.entryTime} Uhr` : ''}</span>
                            </div>
                        )}

                        {/* Beschreibung */}
                        {!!foundTicket.description?.trim() && (
                            <div>
                                <p className="sr-desc-lbl">Ihre Beschreibung</p>
                                <div className="sr-desc">{foundTicket.description}</div>
                            </div>
                        )}

                        {/* Bearbeiter | Fällig bis | Status — 3-Pill-Reihe */}
                        <div className="sr-pill-row">
                            <div className="sr-pill-cell">
                                <span className="sr-pill-lbl">Bearbeiter</span>
                                {foundTicket.technician && foundTicket.technician !== 'N/A' ? (() => {
                                    const p = foundTicket.technician.trim().split(' ');
                                    const initials = p.length >= 2 ? (p[0][0] + p[p.length-1][0]).toUpperCase() : foundTicket.technician.slice(0,2).toUpperCase();
                                    return (
                                        <div className="sr-pill sr-pill-assignee">
                                            <span className="sr-av">{initials}</span>
                                            <span className="sr-pill-name">{foundTicket.technician}</span>
                                        </div>
                                    );
                                })() : (
                                    <div className="sr-pill sr-pill-assignee sr-pill-unassigned">
                                        <span className="sr-av sr-av-un">—</span>
                                        <span className="sr-pill-name">Nicht zugewiesen</span>
                                    </div>
                                )}
                            </div>
                            <div className="sr-pill-cell">
                                <span className="sr-pill-lbl">Fällig bis</span>
                                <div className="sr-pill sr-pill-due">
                                    {foundTicket.dueDate && foundTicket.dueDate !== 'N/A'
                                        ? <><i className="ti ti-calendar-due" style={{ fontSize: 11 }} />{foundTicket.dueDate.slice(0,5)}.</>
                                        : <span style={{ color: 'var(--text-muted)' }}>—</span>
                                    }
                                </div>
                            </div>
                            <div className="sr-pill-cell">
                                <span className="sr-pill-lbl">Status</span>
                                <div className={`sr-pill sr-pill-status ${
                                    foundTicket.status === 'In Arbeit' ? 'sr-status-inarbeit'
                                    : foundTicket.status === 'Überfällig' ? 'sr-status-ueberfaellig'
                                    : foundTicket.status === 'Abgeschlossen' ? 'sr-status-done'
                                    : 'sr-status-offen'
                                }`}>{foundTicket.status}</div>
                            </div>
                        </div>

                        <hr className="sr-divider" />

                        {/* Verlauf */}
                        <div className="portal-notes-container">
                            <p className="notes-title">Verlauf</p>
                            {foundTicket.notes && foundTicket.notes.length > 0 ? (
                                [...foundTicket.notes].reverse().slice(0, 3).map((note, index) => (
                                    <div className="portal-note-item" key={index}>{formatNote(note)}</div>
                                ))
                            ) : <span className="no-notes">Noch keine Nachrichten.</span>}
                        </div>
                      </div>
                      <div className="note-add-section" style={{ paddingBottom: '1rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          Neue Notiz hinzufügen
                          <MicButton value={newNote} onChange={setNewNote} title="Per Sprache eingeben" />
                        </label>
                        <textarea value={newNote} onChange={e => setNewNote(e.target.value)} placeholder="Schreiben Sie hier eine Nachricht..."></textarea>
                        
                        {foundTicket.status === Status.Abgeschlossen ? (
                           <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                <button className="portal-btn btn-primary" onClick={handleAddNewNote} disabled={!newNote.trim()}>Nachricht senden</button>
                                <button className="portal-btn" style={{ backgroundColor: '#dc3545', color: 'white', border: 'none' }} onClick={handleReopenTicket}>
                                    Problem besteht weiter? Ticket wieder eröffnen
                                </button>
                           </div>
                        ) : (
                           <button className="portal-btn btn-primary" onClick={handleAddNewNote} disabled={!newNote.trim()}>Nachricht senden</button>
                        )}
                        
                        {noteAdded && <p className="note-added-success">Erfolgreich hinzugefügt!</p>}
                      </div>
                      </>
                    )}
                </div>
                <div className="portal-actions">
                    <button className="portal-btn btn-secondary" onClick={resetAndGoToMenu}>Zurück zum Hauptmenü</button>
                </div>
            </>
        );
       case 'success':
        return (
            <>
                <div className="success-content">
                    <div className="success-icon-wrapper">
                        <CheckBadgeIcon />
                    </div>
                    <h2 className="portal-subtitle" style={{position: 'static', transform: 'none'}}>Meldung erfolgreich gesendet!</h2>
                    <div className="success-message">
                        <p>Vielen Dank! Ihre Meldung wurde erfolgreich übermittelt. Sie erhalten in Kürze eine Bestätigungs-E-Mail.</p>
                        <div className="success-ticket-id-wrapper">
                            <span className="success-ticket-id">{newlyCreatedTicketId}</span>
                        </div>
                    </div>
                </div>
                <div className="portal-actions">
                    <button className="portal-btn btn-primary" onClick={resetAndGoToMenu}>Zurück zum Hauptmenü</button>
                </div>
            </>
        );
       case 'login-selection':
        return (
            <>
                <div className="portal-header-compact">
                    <button className="back-btn" onClick={() => setView('menu')}><ArrowLeftIcon /></button>
                    <h2>Anmeldung wählen</h2>
                    <div />
                </div>
                <div className="portal-menu" style={{padding: '2rem 1.5rem'}}>
                    <button className="portal-menu-btn" onClick={() => setView('techniker-login')}>
                        <div className="btn-content">
                            <div className="btn-icon"><UserIcon /></div>
                            <div className="btn-text">
                                <span className="btn-title">Anmeldung Service-Team</span>
                                <span className="btn-description">Haustechnik &amp; Hauswirtschaft</span>
                            </div>
                        </div>
                    </button>
                    <button className="portal-menu-btn" onClick={() => setView('admin-login')}>
                        <div className="btn-content">
                            <div className="btn-icon"><KeyIcon /></div>
                            <div className="btn-text">
                                <span className="btn-title">Admin Anmeldung</span>
                                <span className="btn-description">Systemverwaltung</span>
                            </div>
                        </div>
                    </button>
                </div>
            </>
        );
      case 'menu':
      default:
        return (
          <ModernDashboard 
            onReportIssue={() => {
                if (appSettings.portalMaintenance?.enabled) {
                    window.alert(appSettings.portalMaintenance?.message || 'Das Portal befindet sich aktuell in Wartung.');
                    return;
                }
                setView('erfassen');
            }}
            onCheckStatus={() => setView('pruefen')}
            onAdminLogin={() => setView('login-selection')}
            appName={appSettings.appName}
            subtitle={appSettings.portalSubtitle}
            maintenanceEnabled={!!appSettings.portalMaintenance?.enabled}
            maintenanceMessage={appSettings.portalMaintenance?.message || 'Das Portal befindet sich aktuell in Wartung.'}
          />
        );
    }
  };
  
    return (
        <div className="portal-container">
            <style>{`
                :root {
                    --portal-max-width: 550px;
                    --drk-red: #9d0a0e;
                    --drk-red-light: #b30a10;
                    --bg-page: #f6f7f9;
                    --bg-secondary: #ffffff;
                    --bg-tertiary: #f2f3f6;
                    --text-primary: #111827;
                    --text-secondary: rgba(0,0,0,0.75);
                    --text-muted: rgba(0,0,0,0.62);
                    --border: rgba(0,0,0,0.12);
                    --shadow-lg: 0 12px 40px rgba(0,0,0,0.12);
                    --shadow-md: 0 6px 18px rgba(0,0,0,0.10);
                    --accent-success: #198754;
                    --accent-danger: #dc3545;
                }
                .portal-container { 
                    width: 100%; 
                    min-height: 100dvh; 
                    display: flex; 
                    justify-content: center; 
                    align-items: center; 
                    background-color: var(--bg-page); 
                    font-family: 'Inter', sans-serif; 
                    color: var(--text-primary); 
                    padding: 1rem; 
                    overflow: hidden; 
                    -ms-overflow-style: none;
                    scrollbar-width: none;
                }
                .portal-container::-webkit-scrollbar {
                    display: none;
                }
                .portal-box { 
                    width: 100%; 
                    max-width: var(--portal-max-width); 
                    max-height: calc(100dvh - 2rem);
                    background: var(--bg-secondary); 
                    border-radius: 20px; 
                    box-shadow: var(--shadow-lg); 
                    border: 1px solid var(--border); 
                    display: flex; 
                    flex-direction: column; 
                    overflow: hidden; 
                    animation: fadeIn 0.4s ease-out;
                }
                
                @keyframes fadeIn {
                    from { opacity: 0; transform: translateY(10px); }
                    to { opacity: 1; transform: translateY(0); }
                }

                @media (max-width: 900px) {
                  .portal-container { 
                      padding: 0; 
                      align-items: flex-start; 
                      background-color: var(--bg-secondary);
                      height: 100dvh;
                  }
                  .portal-box { border-radius: 0; border: none; box-shadow: none; height: 100dvh; min-height: 100dvh; max-height: 100dvh; }
                }

                .portal-box.view-pruefen { max-width: 450px; }
                .portal-box.view-pruefen form { display: flex; flex-direction: column; flex-grow: 1; }
                
                /* Sub-Header style (Red Header as suggested in draft) */
                .modern-form-header { 
                    background-color: var(--drk-red); 
                    padding: 1.5rem; 
                    color: white; 
                    display: flex; 
                    align-items: center; 
                    gap: 1rem; 
                    flex-shrink: 0;
                }
                .modern-form-header h2 { font-size: 1.5rem; line-height: 1.2; font-weight: 700; margin: 0; flex-grow: 1; text-align: center; margin-right: 32px; }
                .back-btn-white { background: none; border: none; color: white; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 8px; border-radius: 50%; transition: background 0.2s; }
                .back-btn-white:hover { background: rgba(255,255,255,0.15); }
                .header-spacer-small { width: 32px; }

                /* Generic Portal Headers */
                .portal-header.condensed { 
                    padding: 1rem 1.5rem; 
                    display: grid; 
                    grid-template-columns: 44px 1fr 44px; 
                    align-items: center; 
                    border-bottom: 1px solid var(--border);
                    flex-shrink: 0;
                }
                .portal-header-compact {
                    padding: 1rem 1.5rem;
                    display: grid;
                    grid-template-columns: 44px 1fr 44px;
                    align-items: center;
                    border-bottom: 1px solid var(--border);
                    background: var(--bg-tertiary);
                    flex-shrink: 0;
                }
                .portal-header-compact h2 { font-size: 1.1rem; font-weight: 700; text-align: center; margin: 0; }
                .portal-subtitle { font-size: 1.1rem; font-weight: 700; text-align: center; margin: 0; }
                .back-btn { background: none; border: none; color: var(--text-primary); cursor: pointer; padding: 8px; border-radius: 50%; display: flex; align-items: center; justify-content: center; transition: background 0.2s; }
                .back-btn:hover { background: var(--bg-tertiary); }
                .header-spacer { width: 44px; }

                /* Form Styles */
                .portal-form { 
                    padding: 1.5rem; 
                    display: flex; 
                    flex-direction: column; 
                    gap: 1.25rem; 
                    overflow-y: auto;
                    flex: 1 1 auto;
                    min-height: 0;
                    scrollbar-width: none;
                    -ms-overflow-style: none;
                }
                .portal-form::-webkit-scrollbar {
                    display: none;
                }
                .portal-form.centered-form { text-align: center; padding: 3rem 1.5rem; }
                .portal-form.centered-form label { margin-bottom: 1rem; display: block; font-weight: 500; }
                .portal-form.centered-form input { max-width: 300px; margin: 0 auto 1.5rem; text-align: center; font-size: 1.25rem; font-weight: 700; color: var(--drk-red); }
                
                .form-group { display: flex; flex-direction: column; gap: 0.5rem; }
                .form-group label { font-size: 0.95rem; font-weight: 700; color: #1f2937; margin-bottom: 0.1rem; }
                .portal-form input, .portal-form select, .portal-form textarea, .note-add-section textarea {
                    padding: 0.85rem 1.25rem;
                    border-radius: 12px;
                    border: none;
                    background: #f4f5f8;
                    font-size: 1rem;
                    color: #1f2937;
                    transition: all 0.2s;
                    width: 100%;
                    box-sizing: border-box;
                    min-height: 52px;
                    font-family: inherit;
                    -webkit-appearance: none;
                    appearance: none;
                    margin: 0;
                }
                
                .portal-form select {
                    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='%236e6e73' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'%3E%3C/polyline%3E%3C/svg%3E");
                    background-repeat: no-repeat;
                    background-position: right 1.25rem center;
                    background-size: 1.25rem;
                    padding-right: 3rem;
                }
                .portal-form input::placeholder, .portal-form textarea::placeholder, .note-add-section textarea::placeholder {
                    color: #9ca3af;
                }
                .portal-form input:focus, .portal-form select:focus, .portal-form textarea:focus, .note-add-section textarea:focus, .portal-date-wrapper:focus-within {
                    outline: none;
                    background: #eef1f6;
                    box-shadow: inset 0 0 0 2px rgba(179, 0, 12, 0.15);
                }
                .portal-form [aria-invalid="true"], .portal-form [aria-invalid="true"]:focus {
                    background-color: #fdf4f4;
                    box-shadow: inset 0 0 0 1.5px rgba(220, 53, 69, 0.6);
                }
                .portal-date-wrapper {
                    transition: all 0.2s;
                }

                /* KI-Sprechfeld */
                .sprechfeld { display: flex; flex-direction: column; gap: 0.6rem; padding: 1rem; border: 1px solid var(--border); border-radius: 12px; }
                .sprechfeld label { font-size: 1.05rem; font-weight: 700; color: #1f2937; text-align: center; }
                .sprechfeld p { margin: 0; text-align: center; }
                .sprechfeld-info { font-size: 0.9rem; color: var(--text-secondary); }
                .sprechfeld-klein { font-size: 0.75rem; color: var(--text-muted); }
                .mic-gross { min-height: 60px; font-size: 1.1rem; }
                .mic-gross.aktiv { animation: mic-gross-puls 1.4s ease-in-out infinite; }
                @keyframes mic-gross-puls { 0%,100% { box-shadow: 0 0 0 0 rgba(179,0,12,0.45); } 50% { box-shadow: 0 0 0 9px rgba(179,0,12,0); } }
                .sprechfeld-liste { display: flex; flex-direction: column; }
                .sprechfeld-liste button { display: flex; gap: 0.75rem; padding: 0.55rem 0.25rem; background: none; border: none; border-bottom: 1px solid var(--bg-tertiary); font: inherit; font-size: 0.9rem; text-align: left; cursor: pointer; color: var(--text-primary); }
                .sprechfeld-liste span { flex: 0 0 7.2rem; color: var(--text-muted); }
                .sprechfeld-liste b { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
                .sprechfeld-liste .fehlt { color: var(--accent-danger); }

                /* Vorschläge bekannter Melder */
                .melder-vorschlaege { position: absolute; top: 100%; left: 0; right: 0; z-index: 100; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.12); margin: 4px 0 0; padding: 6px; list-style: none; max-height: 200px; overflow-y: auto; }
                .melder-vorschlaege li { padding: 10px 14px; border-radius: 8px; cursor: pointer; font-size: 0.95rem; }
                .melder-vorschlaege li:hover { background: #f3f4f6; }
                .mv-name { font-weight: 600; color: #1f2937; }
                .mv-mail { font-size: 0.8rem; color: #6b7280; }
                .adresse-uebernehmen { padding: 0.75rem 1rem; border-radius: 12px; border: 1px solid var(--border); background: #fff; font: inherit; font-size: 0.9rem; color: var(--text-primary); cursor: pointer; text-align: left; overflow-wrap: anywhere; }

                .error-text { color: var(--accent-danger); font-size: 0.85rem; margin-top: 0.25rem; }
                .info-text { font-size: 0.85rem; padding: 0.5rem; border-radius: 6px; margin-top: 0.5rem; }
                .info-text.recommended { background: rgba(25, 135, 84, 0.1); color: var(--accent-success); }
                
                /* Action Areas */
                .portal-actions { padding: 1rem 1.5rem 1.25rem; display: flex; flex-direction: column; gap: 0.75rem; flex-shrink: 0; background: var(--bg-secondary); border-top: 1px solid var(--bg-tertiary); }
                .portal-btn {
                    padding: 1rem;
                    border-radius: 12px;
                    font-weight: 700;
                    font-size: 1rem;
                    cursor: pointer;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    gap: 0.75rem;
                    transition: all 0.2s;
                    border: none;
                    width: 100%;
                    -webkit-appearance: none;
                    appearance: none;
                    box-sizing: border-box;
                    margin: 0;
                }
                .btn-primary { background: var(--drk-red); color: white; box-shadow: 0 4px 12px rgba(179, 0, 12, 0.2); }
                .btn-primary:hover { background: var(--drk-red-light); transform: translateY(-1px); box-shadow: 0 6px 15px rgba(179, 0, 12, 0.3); }
                .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }
                
                .btn-secondary { background: var(--bg-tertiary); color: var(--text-primary); border: 1px solid var(--border); }
                .btn-secondary:hover { background: var(--border); }

                /* Photo Area */
                .photo-upload-area { display: flex; flex-wrap: wrap; gap: 0.75rem; }
                .photo-preview { position: relative; width: 80px; height: 80px; border-radius: 10px; overflow: hidden; border: 1px solid var(--border); }
                .photo-preview img { width: 100%; height: 100%; object-fit: cover; }
                .remove-photo-btn { position: absolute; top: 4px; right: 4px; background: rgba(0,0,0,0.6); color: white; border: none; border-radius: 50%; width: 22px; height: 22px; cursor: pointer; display: flex; align-items: center; justify-content: center; }
                .photo-buttons { display: flex; gap: 0.5rem; width: 100%; align-items: stretch; }
                .photo-buttons .portal-btn { 
                    flex: 1 1 0%; 
                    padding: 0.6rem 0.5rem; 
                    font-size: 0.85rem; 
                    border-radius: 8px; 
                    border: 1px solid #e5e7eb; 
                    background: #f9fafb; 
                    color: #4b5563; 
                    min-height: auto; 
                    font-weight: 500; 
                    gap: 0.4rem;
                }
                .photo-buttons .portal-btn svg { width: 16px; height: 16px; stroke-width: 2px; }
                .photo-buttons .portal-btn:hover { background: #f3f4f6; border-color: #d1d5db; }

                /* Success & Result States */
                .success-content { padding: 3rem 1.5rem; text-align: center; display: flex; flex-direction: column; align-items: center; gap: 1.5rem; }
                .success-icon-wrapper { color: var(--accent-success); }
                .success-icon-wrapper svg { width: 64px; height: 64px; }
                .success-ticket-id-wrapper { background: var(--bg-tertiary); padding: 1rem 1.5rem; border-radius: 12px; display: flex; align-items: center; gap: 1rem; margin: 1rem 0; width: 100%; justify-content: center; border: 2px dashed var(--border); }
                .success-ticket-id { font-size: 1.75rem; font-weight: 800; color: var(--drk-red); font-family: monospace; letter-spacing: 2px; }
                .copy-btn { background: none; border: none; color: var(--text-muted); cursor: pointer; padding: 8px; border-radius: 50%; transition: all 0.2s; display: flex; align-items: center; justify-content: center; }
                .copy-btn svg { width: 24px; height: 24px; }
                .copy-btn:hover { background: white; color: var(--drk-red); }

                /* Result Details */
                .search-result-text.error { text-align: center; padding: 2rem 1.5rem; color: var(--text-secondary); width: 100%; display: block; }
                .status-result-box { padding: 1.25rem 1.5rem 0; display: flex; flex-direction: column; gap: 0.85rem; }

                /* Ticket-ID Chip + Status-Pill nebeneinander oben */
                .sr-toprow { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
                .sr-id-chip { font-size: 0.78rem; font-weight: 600; color: var(--text-muted); background: var(--bg-tertiary); border: 1px solid var(--border); border-radius: 999px; padding: 0.2rem 0.7rem; letter-spacing: 0.01em; }
                .sr-status-pill { font-size: 0.75rem; font-weight: 700; border-radius: 7px; padding: 0.2rem 0.8rem; border: 1px solid; }
                .sr-status-offen     { background: #F1F0EC; color: #5F5E5A; border-color: #D3D1C7; }
                .sr-status-inarbeit  { background: #E6F1FB; color: #185FA5; border-color: #B5D4F4; }
                .sr-status-ueberfaellig { background: #FCEBEB; color: #A32D2D; border-color: #F7C1C1; }
                .sr-status-done      { background: #EAF3DE; color: #3B6D11; border-color: #C0DD97; }

                /* Betreff */
                .sr-title { font-size: 1.2rem; font-weight: 700; color: var(--text-primary); line-height: 1.3; margin: 0; }

                /* Sendedatum */
                .sr-meta { font-size: 0.78rem; color: var(--text-muted); display: flex; align-items: center; gap: 4px; }

                /* Beschreibung */
                .sr-desc-lbl { font-size: 0.82rem; font-weight: 600; color: var(--text-muted); margin-bottom: 0.25rem; }
                .sr-desc { background: var(--bg-tertiary); border-radius: 10px; padding: 0.65rem 0.85rem; font-size: 0.9rem; color: var(--text-primary); line-height: 1.55; white-space: pre-wrap; }

                /* 3-Pill-Reihe (Bearbeiter | Fällig bis | Status) */
                .sr-pill-row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
                .sr-pill-cell { display: flex; flex-direction: column; align-items: center; gap: 5px; }
                .sr-pill-lbl { font-size: 0.7rem; font-weight: 500; color: var(--text-muted); }
                .sr-pill { display: inline-flex; align-items: center; justify-content: center; gap: 4px; border-radius: 7px; padding: 5px 8px; font-size: 11px; font-weight: 600; border: 0.5px solid; width: 100%; box-sizing: border-box; }
                .sr-pill-assignee { background: var(--bg-tertiary); border-color: var(--border); color: var(--text-primary); }
                .sr-pill-unassigned { color: var(--text-muted); }
                .sr-pill-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                .sr-pill-due { background: var(--bg-tertiary); border-color: var(--border); color: var(--text-primary); }
                .sr-pill-status { }
                .sr-av { width: 18px; height: 18px; border-radius: 50%; background: #FAC775; color: #854F0B; font-size: 7px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
                .sr-av-un { background: transparent; border: 1.5px dashed #9ca3af; color: #9ca3af; font-size: 9px; }

                /* Trennlinie vor Notizen */
                .sr-divider { border: 0; height: 1px; background: var(--bg-tertiary); margin: 0.25rem 0; }

                /* Notizen */
                .portal-notes-container { display: flex; flex-direction: column; gap: 0.4rem; }
                .notes-title { font-size: 0.82rem; font-weight: 600; color: var(--text-muted); margin-bottom: 0.4rem; }
                .portal-note-item { background: var(--bg-tertiary); padding: 0.65rem 0.85rem; border-radius: 10px; font-size: 0.875rem; color: var(--text-primary); line-height: 1.5; }
                .note-meta { display: block; font-size: 0.72rem; color: var(--text-muted); text-align: right; margin-top: 0.25rem; }
                .no-notes { font-size: 0.85rem; color: var(--text-muted); font-style: italic; }

                .note-add-section { padding: 1rem 1.5rem 1.5rem; display: flex; flex-direction: column; gap: 0.75rem; }
                .note-add-section label { font-weight: 600; font-size: 0.88rem; color: var(--text-primary); }

                /* Menu & Selection */
                .portal-menu { display: flex; flex-direction: column; gap: 1rem; }
                .portal-menu-btn { 
                    background: white; 
                    border: 1px solid var(--border); 
                    border-radius: 16px; 
                    padding: 1.25rem; 
                    text-align: left; 
                    cursor: pointer; 
                    transition: all 0.2s; 
                }
                .portal-menu-btn:hover { border-color: var(--drk-red); transform: translateY(-2px); box-shadow: var(--shadow-md); }
                .btn-content { display: flex; align-items: center; gap: 1rem; }
                .btn-icon { color: var(--drk-red); background: rgba(179, 0, 12, 0.05); width: 44px; height: 44px; border-radius: 12px; display: flex; align-items: center; justify-content: center; }
                .btn-icon svg { width: 26px; height: 26px; flex-shrink: 0; stroke-width: 1.8px; display: block; }
                .btn-text { display: flex; flex-direction: column; }
                .btn-title { font-weight: 700; font-size: 1.05rem; }
                .btn-description { font-size: 0.85rem; color: var(--text-muted); }
            `}</style>
            {view === 'menu' ? (
                renderContent()
            ) : (
                <div className={`portal-box view-${view}`}>
                    {renderContent()}
                </div>
            )}
        </div>
    );
};

export default Portal;
