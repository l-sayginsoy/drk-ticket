import { useRef, type Dispatch, type SetStateAction } from 'react';
import type { SprachVorschlag } from '../components/Sprechfeld';

/** Felder, die das KI-Sprechfeld füllen darf, plus E-Mail (die setzt die KI NIE, sie wird höchstens geleert). */
export interface SprachFormular { reporter: string; reporter_email: string; area: string; location: string; title: string; description: string }

interface Optionen {
  /** Vorausgewählter Standort. Nennt die Person keinen, wird er geleert statt falsch gespeichert. */
  startStandort?: string;
  /** Name, wenn keiner genannt wurde (angemeldete Person) */
  ersatzName?: string;
}

/** Übernimmt KI-Vorschläge ins Formular. Gemeinsam für Melder-Portal und „Neues Ticket“ im Team-Bereich. */
export function useSprachFelder<T extends SprachFormular>(setForm: Dispatch<SetStateAction<T>>, locations: string[], { startStandort = '', ersatzName = '' }: Optionen = {}) {
  // Was das Sprechfeld zuletzt eingetragen hat. Nur das darf es ersetzen, von Hand Eingetragenes bleibt stehen.
  const zuletzt = useRef({ reporter: '', area: startStandort, location: '', title: '', description: '' });

  /** Leere Felder der KI ändern nichts. */
  const uebernehmen = (v: SprachVorschlag) => {
    const alt = zuletzt.current;
    const neu = { reporter: v.name, area: locations.includes(v.standort) ? v.standort : '', location: v.stelle, title: v.betreff, description: v.beschreibung };
    const felder = Object.keys(neu) as (keyof typeof neu)[];
    const standortUnklar = !neu.area && !!startStandort && alt.area === startStandort;
    zuletzt.current = { ...alt, ...Object.fromEntries(felder.filter(k => neu[k]).map(k => [k, neu[k]])) };
    if (standortUnklar) zuletzt.current.area = '';
    if (!neu.reporter && !alt.reporter) zuletzt.current.reporter = ersatzName;
    setForm(p => {
      const n: SprachFormular = { ...p };
      if (standortUnklar && p.area === startStandort) n.area = '';
      felder.forEach(k => { if (neu[k] && (!p[k].trim() || p[k] === alt[k])) n[k] = neu[k]; });
      if (!n.reporter.trim()) n.reporter = ersatzName;
      if (n.reporter !== p.reporter && p.reporter.trim()) n.reporter_email = ''; // andere Person → alte Adresse passt nicht mehr
      return { ...p, ...n };
    });
  };

  /** KI ausgefallen: gesprochener Text kommt in die Beschreibung, Getipptes bleibt stehen. */
  const nurText = (text: string) => {
    const alt = zuletzt.current.description;
    zuletzt.current = { ...zuletzt.current, description: text };
    setForm(p => ({
      ...p,
      description: !p.description.trim() || p.description === alt ? text
        : p.description.includes(text) ? p.description : `${p.description.trim()}\n${text}`,
    }));
  };

  return { uebernehmen, nurText };
}
