/** Melder, die auf DIESEM Gerät schon einmal gemeldet haben (localStorage, siehe Portal.tsx). Bewusst keine zentrale
 *  Liste: Das Portal hat keine Anmeldung, sie wäre für jeden im Internet lesbar. */
export interface BekannterMelder { reporter: string; reporter_email: string }

const MAX_VORSCHLAEGE = 6;

/** Treffer ab dem ersten Buchstaben. Wortanfänge zuerst, ab 2 Zeichen auch Treffer mitten im Wort. */
export function melderVorschlaege(liste: BekannterMelder[], eingabe: string, feld: 'name' | 'email'): BekannterMelder[] {
  const q = eingabe.trim().toLowerCase();
  if (!q) return [];
  const rang = (m: BekannterMelder): number => {
    const texte = (feld === 'name' ? [m.reporter] : [m.reporter_email, m.reporter]).map((t) => (t || '').toLowerCase());
    if (texte.some((t) => t.startsWith(q))) return 0;
    if (texte.some((t) => t.split(/[\s.\-_]+/).some((w) => w.startsWith(q)))) return 1;
    return q.length >= 2 && texte.some((t) => t.includes(q)) ? 2 : 9;
  };
  return liste.filter((m) => m?.reporter_email && rang(m) < 9).sort((a, b) => rang(a) - rang(b)).slice(0, MAX_VORSCHLAEGE);
}

/** Adressen, die zu einem bereits eingetragenen Namen gehören (Reihenfolge der Namensteile egal). */
export function adressenZumNamen(liste: BekannterMelder[], name: string): BekannterMelder[] {
  const teile = (s: string) => (s || '').toLowerCase().split(/[\s,]+/).filter(Boolean).sort().join(' ');
  const gesucht = teile(name);
  return gesucht ? liste.filter((m) => m?.reporter_email && teile(m.reporter) === gesucht).slice(0, MAX_VORSCHLAEGE) : [];
}

export const REPORTER_PROFILE_KEY = 'facility-management-reporter-profile';

/** Liste dieses Geräts, neueste zuerst */
export function bekannteMelder(): BekannterMelder[] {
  try {
    const list = JSON.parse(localStorage.getItem(REPORTER_PROFILE_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/** Team-Bereich: zusätzlich Melder aus den ohnehin geladenen Tickets (nur im Speicher, nie auf dem Gerät abgelegt) */
export function mitTicketMeldern(liste: BekannterMelder[], tickets: { reporter?: string; reporter_email?: string }[]): BekannterMelder[] {
  const alle = new Map<string, BekannterMelder>();
  for (const m of [...liste, ...tickets]) {
    const reporter = (m.reporter || '').trim(), reporter_email = (m.reporter_email || '').trim();
    const key = `${reporter}|${reporter_email}`.toLowerCase();
    if (reporter && reporter_email && !alle.has(key)) alle.set(key, { reporter, reporter_email });
  }
  return [...alle.values()];
}
