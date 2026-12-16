// Ticket-Regeln auf dem Server (Claude-Connector und Überfällig-Mail).
// Zuweisung, Kategorie und Werktage sind eine Kopie der Regeln aus App.tsx (assignTicket, inferCategoryFromText,
// addWorkdays). Bei Änderungen bitte beide Stellen anpassen; scripts/test-claude.mjs vergleicht sie.

const TZ = 'Europe/Berlin';
const pad = (n) => String(n).padStart(2, '0');

/** Heutiges Datum und Uhrzeit in Deutschland (der Server läuft in UTC). */
const jetzt = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('de-DE', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { iso: `${p.year}-${p.month}-${p.day}`, de: `${p.day}.${p.month}.${p.year}`, zeit: `${p.hour}:${p.minute}`, wochentag: p.weekday };
};
const isoToDe = (iso) => iso.split('-').reverse().join('.');
/** TT.MM.JJJJ → JJJJ-MM-TT, sonst null */
const deToIso = (de) => {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(de || '').trim());
  return m ? `${m[3]}-${pad(m[2])}-${pad(m[1])}` : null;
};
const isEchtesDatum = (iso) => /^\d{4}-\d{2}-\d{2}$/.test(iso) && !isNaN(Date.parse(iso)) && new Date(iso).toISOString().slice(0, 10) === iso;
const tageZwischen = (vonIso, bisIso) => Math.round((Date.parse(bisIso) - Date.parse(vonIso)) / 86400000);

/** Feiertage Rheinland-Pfalz (wie getRlpHolidays in App.tsx). */
const feiertage = (year) => {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const ostern = Date.UTC(year, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
  return new Set([
    ...['01-01', '05-01', '10-03', '11-01', '12-25', '12-26'].map((x) => `${year}-${x}`),
    ...[-2, 1, 39, 49, 50, 60].map((n) => new Date(ostern + n * 86400000).toISOString().slice(0, 10)),
  ]);
};
const istArbeitstag = (iso) => {
  const tag = new Date(iso).getUTCDay();
  return tag !== 0 && tag !== 6 && !feiertage(Number(iso.slice(0, 4))).has(iso);
};
const plusWerktage = (iso, n) => {
  let t = Date.parse(iso);
  while (n > 0) {
    t += 86400000;
    if (istArbeitstag(new Date(t).toISOString().slice(0, 10))) n--;
  }
  return new Date(t).toISOString().slice(0, 10);
};

// --- Zuweisung (wie App.tsx) ---
const keywordMatchesText = (keyword, text) => {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return false;
  return new RegExp(`(?<![a-zäöüß])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zäöüß])`, 'i').test(text);
};
const LEARN_THRESHOLD = 2;
const LEARN_STOPWORDS = new Set([
  'der','die','das','und','oder','ist','war','sind','ein','eine','einen','einem','einer','eines',
  'den','dem','des','für','von','vor','nach','bei','mit','aus','auf','zur','zum','beim','sowie',
  'nicht','kein','keine','mehr','sehr','auch','schon','aber','wie','was','wer','wann','warum',
  'dass','weil','wenn','dann','muss','soll','kann','wegen','etwas','hier','dort','sich','man',
  'wir','ich','sie','ihr','uns','euch','ihre','ihren','seine','sein','dieser','diese','dieses',
  'alle','alles','durch','über','unter','ohne','gegen','bzw','usw','etc','bitte','noch','wird',
  'werden','wurde','haben','sowie','bzw',
]);
const extractKeywords = (text) => [...new Set((text || '').toLowerCase().split(/[^a-zäöüß]+/).filter((w) => w.length >= 4 && !LEARN_STOPWORDS.has(w)))];

const verfuegbare = (users) => users.filter((u) => ['techniker', 'hauswirtschaft'].includes(u.role) && u.isActive && u.availability?.status === 'Verfügbar');
const last = (tickets, name) => tickets.filter((t) => t.technician === name && t.status !== 'Abgeschlossen').length;

const learnedRoutingPick = (text, learned, users, tickets) => {
  if (!learned) return 'N/A';
  const namen = new Set(verfuegbare(users).map((u) => u.name));
  const votes = new Map();
  for (const kw of extractKeywords(text)) {
    let topName = '', topCount = 0;
    for (const [name, count] of Object.entries(learned[kw] || {})) if (count > topCount) { topCount = count; topName = name; }
    if (topName && topCount >= LEARN_THRESHOLD && namen.has(topName)) votes.set(topName, (votes.get(topName) || 0) + topCount);
  }
  let winner = '', best = -1;
  for (const [name, score] of votes) {
    if (score > best) { best = score; winner = name; }
    else if (score === best && last(tickets, name) < last(tickets, winner)) winner = name;
  }
  return winner || 'N/A';
};

const assignTicket = ({ title, description }, users, tickets, rules, learned) => {
  const text = `${title || ''} ${description || ''}`.toLowerCase();
  const rule = rules.find((r) => r.keyword.split(',').some((kw) => keywordMatchesText(kw, text)));
  if (!rule) return learnedRoutingPick(text, learned, users, tickets);
  const pool = verfuegbare(users).filter((u) => (rule.assignees || []).includes(u.name));
  if (!pool.length) return 'N/A';
  return pool.map((u) => ({ name: u.name, load: last(tickets, u.name) })).sort((a, b) => a.load - b.load)[0].name;
};

const enthaeltStichwort = (rule, lower) => rule.keyword.split(',').some((kw) => kw.trim() && lower.includes(kw.trim().toLowerCase()));
const inferCategoryFromText = (text, rules) => rules.find((r) => r.categoryId && enthaeltStichwort(r, text.toLowerCase()))?.categoryId || '';

/** Priorität wie handleAddNewTicket bei Meldungen: Regel vor Kategorie vor „Niedrig". */
const bestimmePrioritaet = (text, categoryId, settings) =>
  (settings.routingRules || []).find((r) => enthaeltStichwort(r, text.toLowerCase()))?.priority
  || (settings.ticketCategories || []).find((c) => c.id === categoryId)?.default_priority
  || 'Niedrig';

// --- Überfällig ---
/** Tage über dem Termin (0 = nicht überfällig). Zurückgestellte und abgeschlossene zählen nie. */
const tageUeberfaellig = (ticket, heuteIso) => {
  if (['Abgeschlossen', 'Zurückgestellt'].includes(ticket.status)) return 0;
  const faellig = deToIso(ticket.dueDate);
  return faellig && faellig < heuteIso ? tageZwischen(faellig, heuteIso) : 0;
};

module.exports = {
  TZ, jetzt, isoToDe, deToIso, isEchtesDatum, istArbeitstag, plusWerktage,
  assignTicket, inferCategoryFromText, bestimmePrioritaet, tageUeberfaellig,
};
