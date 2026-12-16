import React, { useState, type Dispatch, type SetStateAction } from 'react';
import { adressenZumNamen, melderVorschlaege, type BekannterMelder } from '../utils/melderVorschlaege';

type MelderFelder = { reporter: string; reporter_email: string };

/** Vorschläge für Name und E-Mail ab dem ersten Buchstaben. Gemeinsam für Melder-Portal und „Neues Ticket“ im Team-Bereich. */
export function useMelderVorschlaege<T extends MelderFelder>(bekannte: BekannterMelder[], form: T, setForm: Dispatch<SetStateAction<T>>) {
  const [offen, setOffen] = useState<{ feld: 'name' | 'email'; liste: BekannterMelder[] } | null>(null);

  const tippeName = (value: string) => {
    // E-Mail nur über Vorschlag-Auswahl setzen – beim manuellen Tippen immer leeren
    setForm(p => ({ ...p, reporter: value, reporter_email: '' }));
    setOffen({ feld: 'name', liste: melderVorschlaege(bekannte, value, 'name') });
  };
  const tippeEmail = (value: string) => {
    setForm(p => ({ ...p, reporter_email: value }));
    setOffen({ feld: 'email', liste: melderVorschlaege(bekannte, value, 'email') });
  };
  const waehle = (m: BekannterMelder) => {
    // Im E-Mail-Feld bleibt ein schon eingetragener Name stehen
    const nurEmail = offen?.feld === 'email';
    setForm(p => ({ ...p, reporter: nurEmail && p.reporter.trim() ? p.reporter : m.reporter, reporter_email: m.reporter_email }));
    setOffen(null);
  };
  const schliessen = () => { setTimeout(() => setOffen(null), 200); };

  const liste = (feld: 'name' | 'email') => offen?.feld === feld && offen.liste.length > 0 && (
    <ul className="melder-vorschlaege">
      {offen.liste.map(m => (
        // onMouseDown statt onClick: kommt vor dem onBlur, das die Liste schließt
        <li key={`${m.reporter}|${m.reporter_email}`} onMouseDown={() => waehle(m)}>
          <div className="mv-name">{m.reporter}</div>
          <div className="mv-mail">{m.reporter_email}</div>
        </li>
      ))}
    </ul>
  );

  // Adresse zum eingetragenen Namen: nur anbieten, nie selbst eintragen
  const passende = form.reporter_email.trim() || offen?.liste.length ? [] : adressenZumNamen(bekannte, form.reporter);
  const adressKnoepfe = passende.map(m => (
    <button type="button" key={m.reporter_email} className="adresse-uebernehmen"
      onClick={() => setForm(p => ({ ...p, reporter_email: m.reporter_email }))}>
      <b>{m.reporter_email}</b> übernehmen
    </button>
  ));

  return { tippeName, tippeEmail, schliessen, liste, adressKnoepfe };
}
