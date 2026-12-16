import React, { useCallback, useEffect, useRef, useState } from 'react';

interface Props {
  value: string;
  onChange: (text: string) => void;
  lang?: string;
  title?: string;
  disabled?: boolean;
  /** Großer beschrifteter Knopf (KI-Sprechfeld im Portal) statt kleines Symbol */
  gross?: boolean;
  onActiveChange?: (active: boolean) => void;
  /** Aufnahme beendet, letzter Text ist angekommen */
  onFinish?: (text: string) => void;
  /** Sprechpause: Text ist vollständig erkannt, die Aufnahme läuft weiter */
  onPause?: (text: string) => void;
  /** Mikrofon gesperrt oder Erkennung nicht erreichbar. Ist der Handler gesetzt, endet die Aufnahme dann. */
  onError?: (reason: string) => void;
}

/** So lange nichts Neues kommt, gilt es als Sprechpause */
const PAUSE_MS = 600;

const SpeechRecognition =
  typeof window !== 'undefined'
    ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    : null;

// Gesprochene Satzzeichen in Symbole umwandeln
function applyPunctuation(text: string): string {
  return text
    .replace(/\s*\bKomma\b\s*/gi, ', ')
    .replace(/\s*\bPunkt\b\s*/gi, '. ')
    .replace(/\s*\bAusrufezeichen\b\s*/gi, '! ')
    .replace(/\s*\bFragezeichen\b\s*/gi, '? ')
    .replace(/\s*\bDoppelpunkt\b\s*/gi, ': ')
    .replace(/\s*\bSemikolon\b\s*/gi, '; ')
    .replace(/\s*\bBindestrich\b\s*/gi, '-')
    .replace(/\s*\b(?:neue Zeile|Absatz|Zeilenumbruch)\b\s*/gi, '\n')
    .replace(/  +/g, ' ')
    .trim();
}

export default function MicButton({ value, onChange, lang = 'de-DE', title = 'Spracheingabe', disabled = false, gross = false, onActiveChange, onFinish, onPause, onError }: Props) {
  const [active, setActiveState] = useState(false);
  // Immer die aktuellen Handler aufrufen, auch aus einer länger laufenden Aufnahme heraus
  const handlers = useRef({ onActiveChange, onFinish, onPause, onError });
  handlers.current = { onActiveChange, onFinish, onPause, onError };
  const pauseTimer = useRef<number | undefined>(undefined);
  const inPause = useRef(false);
  const setActive = useCallback((a: boolean) => { setActiveState(a); handlers.current.onActiveChange?.(a); }, []);
  const lastTextRef = useRef('');
  const recRef = useRef<any>(null);
  const activeRef = useRef(false);
  // Text im Feld bevor Mikrofon gestartet wurde (+ bereits bestätigte Finals aus Neustarts)
  const baseRef = useRef('');
  // Finals die in der aktuellen Erkennungs-Session gesammelt wurden
  const finalRef = useRef('');

  // Formular verlassen: Mikrofon aus, kein Neustart
  useEffect(() => () => {
    window.clearTimeout(pauseTimer.current);
    activeRef.current = false;
    if (recRef.current) { recRef.current.onend = null; recRef.current.onresult = null; recRef.current.abort?.(); }
  }, []);

  const startRec = useCallback(() => {
    if (!SpeechRecognition || !activeRef.current) return;

    const rec = new SpeechRecognition();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (e: any) => {
      let newFinals = '';
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) {
          newFinals += (newFinals ? ' ' : '') + e.results[i][0].transcript.trim();
        } else {
          interim += e.results[i][0].transcript;
        }
      }
      if (newFinals) {
        const processed = applyPunctuation(newFinals);
        finalRef.current = finalRef.current
          ? finalRef.current + ' ' + processed
          : processed;
      }
      const confirmed = [baseRef.current, finalRef.current].filter(Boolean).join(' ');
      const display = interim ? [confirmed, interim].filter(Boolean).join(' ') : confirmed;
      lastTextRef.current = display;
      if (activeRef.current) window.clearTimeout(pauseTimer.current);
      inPause.current = false;
      if (activeRef.current && !interim && handlers.current.onPause) {
        pauseTimer.current = window.setTimeout(() => {
          if (!activeRef.current) return;
          inPause.current = true;
          handlers.current.onPause?.(display);
        }, PAUSE_MS);
      }
      onChange(display);
    };

    rec.onend = () => {
      if (!activeRef.current) {
        window.clearTimeout(pauseTimer.current);
        setActive(false);
        handlers.current.onFinish?.(lastTextRef.current);
        return;
      }
      // Vor dem Neustart: bestätigte Finals in die Basis übernehmen
      const confirmed = [baseRef.current, finalRef.current].filter(Boolean).join(' ');
      baseRef.current = confirmed;
      finalRef.current = '';
      // Kurze Pause damit der Browser nicht sofort wieder abbricht
      setTimeout(startRec, 150);
    };

    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        activeRef.current = false;
        setActive(false);
        handlers.current.onError?.(e.error);
      } else if (handlers.current.onError && (e.error === 'network' || e.error === 'audio-capture')) {
        activeRef.current = false; // onend folgt und schließt die Aufnahme ab
        handlers.current.onError(e.error);
      }
      // Bei 'no-speech', 'network' usw. feuert onend → Neustart läuft dort
    };

    recRef.current = rec;
    try { rec.start(); } catch { /* bereits aktiv */ }
  }, [lang, onChange, setActive]);

  const toggle = useCallback(() => {
    if (activeRef.current) {
      activeRef.current = false;
      window.clearTimeout(pauseTimer.current);
      if (inPause.current && recRef.current && handlers.current.onFinish) {
        // In der Sprechpause ist alles erkannt: nicht erst auf das Ende der Aufnahme warten
        recRef.current.onend = null;
        recRef.current.onresult = null;
        recRef.current.stop();
        setActive(false);
        handlers.current.onFinish(lastTextRef.current);
        return;
      }
      // Mit onFinish erst nach dem letzten Ergebnis umschalten (onend), sonst sofort
      if (!handlers.current.onFinish) setActive(false);
      const rec = recRef.current;
      rec?.stop();
      // Meldet der Browser das Ende nicht (kurz vor einem Neustart, manche iPhones), selbst abschließen
      if (handlers.current.onFinish) pauseTimer.current = window.setTimeout(() => {
        if (!rec?.onend) return;
        rec.onend();
        rec.onend = null;
        rec.onresult = null;
      }, 1500);
      return;
    }
    if (active) return; // Aufnahme schließt gerade ab (Doppeltipp)
    // Aktuellen Feldinhalt als Basis merken
    baseRef.current = value;
    finalRef.current = '';
    lastTextRef.current = value;
    inPause.current = false;
    activeRef.current = true;
    setActive(true);
    startRec();
  }, [active, value, startRec, setActive]);

  if (!SpeechRecognition) return null;

  if (gross) {
    return (
      <button type="button" className={`portal-btn btn-primary mic-gross${active ? ' aktiv' : ''}`} onClick={toggle} disabled={disabled} aria-pressed={active}>
        <i className={`ti ${active ? 'ti-player-stop' : 'ti-microphone'}`} style={{ fontSize: 24 }} />
        {active ? 'Fertig gesprochen' : 'Jetzt sprechen'}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled}
      title={active ? 'Aufnahme stoppen' : title}
      style={{
        background: 'none',
        border: 'none',
        cursor: 'pointer',
        padding: '4px 5px',
        borderRadius: 6,
        color: active ? '#dc2626' : 'var(--text-muted)',
        fontSize: 17,
        lineHeight: 1,
        flexShrink: 0,
        display: 'inline-flex',
        alignItems: 'center',
        transition: 'color 0.15s',
      }}
    >
      <i
        className="ti ti-microphone"
        style={{ animation: active ? 'mic-pulse 1s ease-in-out infinite' : 'none' }}
      />
      <style>{`@keyframes mic-pulse { 0%,100%{opacity:1} 50%{opacity:0.3} }`}</style>
    </button>
  );
}
