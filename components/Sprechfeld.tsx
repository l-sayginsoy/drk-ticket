import React, { useCallback, useEffect, useRef, useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase';
import MicButton from './MicButton';

/** Antwort der Cloud Function portalSpracheAuswerten. Eine E-Mail-Adresse gehört bewusst NICHT dazu. */
export interface SprachVorschlag { name: string; standort: string; stelle: string; betreff: string; beschreibung: string }

interface Props {
  onVorschlag: (v: SprachVorschlag) => void;
  /** KI nicht erreichbar: der gesprochene Text darf nicht verloren gehen */
  onAusfall: (text: string) => void;
  onBusy: (busy: boolean) => void;
  /** Aktueller Stand des Formulars zum schnellen Prüfen */
  angaben: { label: string; wert: string; feldId: string; freiwillig?: boolean }[];
  anleitung?: string;
  beispiel?: string;
}

const CSS = `
/* KI-Sprechfeld */
.sprechfeld { display: flex; flex-direction: column; gap: 0.6rem; padding: 1rem; border: 1px solid var(--border); border-radius: 12px; }
.sprechfeld label { font-size: 1.05rem; font-weight: 700; color: var(--text-primary); text-align: center; }
.sprechfeld p { margin: 0; text-align: center; }
.sprechfeld-info { font-size: 0.9rem; color: var(--text-secondary); }
.sprechfeld-klein { font-size: 0.75rem; color: var(--text-muted); }
.sprechfeld label { display: block; margin: 0; min-height: 0; }
.sprechfeld textarea { width: 100%; box-sizing: border-box; min-height: 52px; padding: 0.85rem 1.25rem; border: none; border-radius: 12px; background: var(--bg-tertiary); color: var(--text-primary); font: inherit; font-size: 1rem; }
.sf-knopf { width: 100%; box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 0.75rem; padding: 1rem; border: 1px solid var(--border); border-radius: 12px; background: var(--bg-tertiary); color: var(--text-primary); font: inherit; font-size: 1rem; font-weight: 700; cursor: pointer; }
.sf-knopf:disabled { opacity: 0.5; cursor: not-allowed; }
.mic-gross { min-height: 60px; font-size: 1.1rem; border: none; background: #9d0a0e; color: #fff; box-shadow: 0 4px 12px rgba(179, 0, 12, 0.2); }
.mic-gross:hover:not(:disabled) { background: #b30a10; }
.mic-gross.aktiv { animation: mic-gross-puls 1.4s ease-in-out infinite; }
@keyframes mic-gross-puls { 0%,100% { box-shadow: 0 0 0 0 rgba(179,0,12,0.45); } 50% { box-shadow: 0 0 0 9px rgba(179,0,12,0); } }
.sprechfeld-liste { display: flex; flex-direction: column; }
.sprechfeld-liste button { display: flex; gap: 0.75rem; padding: 0.55rem 0.25rem; background: none; border: none; border-bottom: 1px solid var(--bg-tertiary); font: inherit; font-size: 0.9rem; text-align: left; cursor: pointer; color: var(--text-primary); }
.sprechfeld-liste span { flex: 0 0 7.2rem; color: var(--text-muted); }
.sprechfeld-liste b { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.sprechfeld-liste .fehlt { color: var(--accent-danger, #dc3545); }

/* Vorschläge bekannter Melder */
.melder-vorschlaege { position: absolute; top: 100%; left: 0; right: 0; z-index: 100; background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.12); margin: 4px 0 0; padding: 6px; list-style: none; max-height: 200px; overflow-y: auto; }
.melder-vorschlaege li { padding: 10px 14px; border-radius: 8px; cursor: pointer; font-size: 0.95rem; }
.melder-vorschlaege li:hover { background: var(--bg-tertiary); }
.mv-name { font-weight: 600; color: var(--text-primary); }
.mv-mail { font-size: 0.8rem; color: var(--text-muted); }
.adresse-uebernehmen { padding: 0.75rem 1rem; border-radius: 12px; border: 1px solid var(--border); background: var(--bg-secondary); font: inherit; font-size: 0.9rem; color: var(--text-primary); cursor: pointer; text-align: left; overflow-wrap: anywhere; }
`;

const auswerten = httpsCallable<{ text: string } | { aufwaermen: true }, SprachVorschlag>(functions, 'portalSpracheAuswerten', { timeout: 20000 });

/** Höchstens so oft wird je Aufnahme schon in einer Sprechpause ausgewertet (Tagesgrenze schonen) */
const MAX_VORAB = 3;

export const springeZuFeld = (id: string) => {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
};

export default function Sprechfeld({ onVorschlag, onAusfall, onBusy, angaben,
  anleitung = 'Nennen Sie bitte Ihren Namen sowie Ort und Anliegen.',
  beispiel = 'Beispiel: Ich bin Erika Muster. In Zimmer 214 tropft der Wasserhahn.' }: Props) {
  const [text, setText] = useState('');
  const [aufnahme, setAufnahme] = useState(false);
  const [status, setStatus] = useState<'leer' | 'laedt' | 'fertig' | 'ausfall'>('leer');
  const [hinweis, setHinweis] = useState('');

  // Server wecken, solange die Person noch spricht. Schlägt das fehl, ist nichts verloren.
  useEffect(() => { auswerten({ aufwaermen: true }).catch(() => {}); }, []);

  // Schon in der Sprechpause auswerten, damit das Ergebnis bei „Fertig gesprochen“ meist sofort da ist
  const vorab = useRef<{ text: string; ergebnis: Promise<SprachVorschlag | null> } | null>(null);
  const vorabZahl = useRef(0);
  const onPause = useCallback((roh: string) => {
    const t = roh.trim();
    if (t.length < 15 || vorab.current?.text === t || vorabZahl.current >= MAX_VORAB) return;
    vorabZahl.current++;
    vorab.current = { text: t, ergebnis: auswerten({ text: t }).then(r => r.data, () => null) };
  }, []);

  const starteAuswertung = async (roh: string) => {
    const t = roh.trim();
    if (status === 'laedt' || t.length < 5) return;
    setHinweis('');
    setStatus('laedt');
    onBusy(true);
    try {
      const fertig = vorab.current?.text === t ? await vorab.current.ergebnis : null;
      onVorschlag(fertig ?? (await auswerten({ text: t })).data);
      setStatus('fertig');
    } catch (err) {
      console.error('Sprechfeld: Auswertung fehlgeschlagen', err);
      onAusfall(t);
      setStatus('ausfall');
    } finally {
      vorab.current = null;
      vorabZahl.current = 0;
      onBusy(false);
    }
  };

  const onMicFehler = useCallback((grund: string) => setHinweis(grund === 'not-allowed' || grund === 'service-not-allowed'
    ? 'Das Mikrofon ist nicht freigegeben. Bitte im Browser erlauben oder den Text eintippen.'
    : 'Die Spracheingabe geht hier gerade nicht. Bitte den Text eintippen.'), []);

  return (
    <div className="sprechfeld">
      <style>{CSS}</style>
      <label htmlFor="sprechfeld-text">Einfach sprechen statt tippen</label>
      <p className="sprechfeld-info">{anleitung}</p>
      <MicButton
        gross
        value={text}
        onChange={setText}
        onActiveChange={setAufnahme}
        onFinish={starteAuswertung}
        onPause={onPause}
        onError={onMicFehler}
        disabled={status === 'laedt'}
      />
      <textarea
        id="sprechfeld-text"
        rows={3}
        maxLength={2000}
        placeholder={beispiel}
        value={text}
        readOnly={aufnahme || status === 'laedt'}
        onChange={e => setText(e.target.value)}
      />
      {!aufnahme && text.trim().length >= 5 && (
        <button type="button" className="sf-knopf" disabled={status === 'laedt'} onClick={() => void starteAuswertung(text)}>
          {status === 'laedt' ? 'Wird ausgefüllt…' : 'Formular ausfüllen'}
        </button>
      )}
      <div role="status">
        {hinweis && <p className="sprechfeld-info">{hinweis}</p>}
        {status === 'ausfall' && <p className="sprechfeld-info">Das automatische Ausfüllen klappt gerade nicht. Ihr Text steht jetzt in der Beschreibung. Bitte ergänzen Sie den Rest selbst.</p>}
        {status === 'fertig' && <p className="sprechfeld-info">Bitte kurz prüfen. Zum Ändern antippen.</p>}
      </div>
      {status === 'fertig' && (
        <div className="sprechfeld-liste">
          {angaben.map(a => (
            <button type="button" key={a.feldId} onClick={() => springeZuFeld(a.feldId)}>
              <span>{a.label}</span>
              {a.wert.trim() ? <b>{a.wert}</b> : a.freiwillig ? <span>freiwillig</span> : <b className="fehlt">fehlt noch</b>}
            </button>
          ))}
        </div>
      )}
      <p className="sprechfeld-klein">Eine KI hilft beim Ausfüllen. Bitte nichts Persönliches über Bewohner sagen. Die Zimmernummer reicht.</p>
    </div>
  );
}
