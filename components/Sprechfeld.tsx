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
  angaben: { label: string; wert: string; feldId: string }[];
}

const auswerten = httpsCallable<{ text: string } | { aufwaermen: true }, SprachVorschlag>(functions, 'portalSpracheAuswerten', { timeout: 20000 });

/** Höchstens so oft wird je Aufnahme schon in einer Sprechpause ausgewertet (Tagesgrenze schonen) */
const MAX_VORAB = 3;

export const springeZuFeld = (id: string) => {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.focus({ preventScroll: true });
};

export default function Sprechfeld({ onVorschlag, onAusfall, onBusy, angaben }: Props) {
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
      <label htmlFor="sprechfeld-text">Einfach sprechen statt tippen</label>
      <p className="sprechfeld-info">Nennen Sie bitte Ihren Namen sowie Ort und Anliegen.</p>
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
        placeholder="Beispiel: Ich bin Erika Muster. In Zimmer 214 tropft der Wasserhahn."
        value={text}
        readOnly={aufnahme || status === 'laedt'}
        onChange={e => setText(e.target.value)}
      />
      {!aufnahme && text.trim().length >= 5 && (
        <button type="button" className="portal-btn btn-secondary" disabled={status === 'laedt'} onClick={() => void starteAuswertung(text)}>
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
              {a.wert.trim() ? <b>{a.wert}</b> : <b className="fehlt">fehlt noch</b>}
            </button>
          ))}
        </div>
      )}
      <p className="sprechfeld-klein">Der Text wird zum Ausfüllen von einer KI bei Google in der EU verarbeitet. Bitte nennen Sie keine Namen oder Krankheiten von Bewohnern.</p>
    </div>
  );
}
