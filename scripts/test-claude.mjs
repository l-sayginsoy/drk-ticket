// Test von Claude-Connector und Überfällig-Mail gegen die LOKALEN Emulatoren (nie Live, nie echte Mails).
// Voraussetzung: functions/.env.local mit CLAUDE_KEY_HASH des Testschlüssels, Emulatoren laufen, seed-emulator.mjs --emulator:
//   node -e "console.log('CLAUDE_KEY_HASH='+require('crypto').createHash('sha256').update('drk_test').digest('hex'))" > functions/.env.local
// Nach dem Test functions/.env.local wieder löschen.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
process.argv.push('--emulator');
process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
const { writeDoc, getDocRaw, FS_BASE, PROJECT, DB, fromFs } = await import('./lib/live.mjs');
const require = createRequire(new URL('../functions/', import.meta.url));
const L = require('./ticketLogik.js');
const { sendeUeberfaelligMails, baueMail } = require('./ueberfaelligMail.js');

let fehler = 0;
const check = (name, ok, extra = '') => { if (!ok) fehler++; console.log(`${ok ? '✔' : '✘'} ${name}${!ok && extra ? ' – ' + extra : ''}`); };
const owner = { Authorization: 'Bearer owner' };
const alle = async (c) => ((await (await fetch(`${FS_BASE}/${c}?pageSize=300`, { headers: owner })).json()).documents || [])
  .map((d) => Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, fromFs(v)])));
const loeschen = (p) => fetch(`${FS_BASE}/${p}`, { method: 'DELETE', headers: owner });

const URL_ = `http://127.0.0.1:5001/${PROJECT}/europe-west3/claudeConnector`;
const roh = (body, key = 'drk_test', method = 'POST') => fetch(URL_, {
  method, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  body: method === 'POST' ? JSON.stringify(body) : undefined,
});
const rpc = async (method, params = {}) => (await (await roh({ jsonrpc: '2.0', id: 1, method, params })).json());
const ruf = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); return { text: r.result?.content?.[0]?.text || JSON.stringify(r), err: !!r.result?.isError || !!r.error }; };

// --- Ausgangslage ---
const users = (await getDocRaw('app_data/facility-management-users')).data.value;
const orte = ['Schlosspark', 'Ebertpark', 'Rheinufer', 'An den Seen', 'Küche', 'Kleiner Saal'].map((name, i) => ({ id: `l${i}`, name, isActive: true }));
const ausgangOrte = (await getDocRaw('app_data/facility-management-locations')).data;
await writeDoc('app_data/facility-management-locations', { value: orte }, null);
const abwesend = users.map((u) => (u.name === 'Ali Najafi' ? { ...u, availability: { status: 'Abwesend', leaveUntil: null } } : u));
await writeDoc('app_data/facility-management-users', { value: abwesend }, null);
const vorher = new Set((await alle('tickets')).map((t) => t.id));
const heute = L.jetzt();
const spaeter = L.plusWerktage(heute.iso, 20);

// --- Zugang ---
check('ohne Schlüssel abgelehnt', (await roh({}, null)).status === 401);
check('falscher Schlüssel abgelehnt', (await roh({}, 'drk_falsch')).status === 401);
check('GET abgelehnt', (await roh(null, 'drk_test', 'GET')).status === 405);
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
check('Anmeldung liefert Anleitung', /ein Ticket je Arbeit/.test(init.result?.instructions || ''), JSON.stringify(init));
const tools = (await rpc('tools/list')).result?.tools?.map((t) => t.name).sort().join();
check('genau vier Werkzeuge', tools === 'stammdaten_lesen,tickets_anlegen,ueberfaellige_anzeigen,veranstaltung_anlegen', tools);
check('Stammdaten zeigen Abwesenheit', /Ali Najafi \(techniker, ABWESEND\)/.test((await ruf('stammdaten_lesen')).text));

// --- Meldungen ---
let r = await ruf('tickets_anlegen', { tickets: [
  { titel: 'Lampe defekt', ort: 'Zimmer 102' },
  { titel: 'Wasserhahn tropft', ort: 'Zimmer 214' },
  { titel: 'Leisten erneuern', bereich: 'küche', bearbeiter: 'Heiko', prioritaet: 'Hoch', faellig_am: spaeter },
  { titel: 'Kommode entsorgen', ort: 'Flur', bereich: 'Rheinufer', bearbeiter: 'Ali Najafi' },
] });
let t = (await alle('tickets')).filter((x) => !vorher.has(x.id));
const mit = (titel) => t.find((x) => x.title === titel) || {};
check('vier Tickets aus einem Aufruf', !r.err && t.length === 4, r.text);
check('Zimmer 102 → Schlosspark', mit('Lampe defekt').area === 'Schlosspark' && mit('Lampe defekt').location === 'Zimmer 102' && mit('Lampe defekt').status === 'Offen');
check('Termin ohne Angabe: 2 Werktage', mit('Lampe defekt').dueDate === L.isoToDe(L.plusWerktage(heute.iso, 2)), mit('Lampe defekt').dueDate);
check('Regel greift: Person, Priorität, Kategorie', mit('Wasserhahn tropft').technician === 'Heiko Saupert' && mit('Wasserhahn tropft').priority === 'Hoch' && mit('Wasserhahn tropft').categoryId === 'cat-1' && mit('Wasserhahn tropft').area === 'Ebertpark');
check('genannte Person, Priorität und Termin', mit('Leisten erneuern').technician === 'Heiko Saupert' && mit('Leisten erneuern').dueDate === L.isoToDe(spaeter) && mit('Leisten erneuern').area === 'Küche');
check('abwesende Person → geparkt', mit('Kommode entsorgen').status === 'Zurückgestellt' && mit('Kommode entsorgen').parkedForReturnOf === 'Ali Najafi');
check('ohne Regel: deutlich ohne Bearbeiter', mit('Lampe defekt').technician === 'N/A' && /ohne Bearbeiter/.test(r.text));

r = await ruf('tickets_anlegen', { tickets: [{ titel: 'Lampe  Defekt', ort: 'zimmer 102' }] });
check('Wiederholung legt nichts doppelt an', /schon vorhanden/.test(r.text) && (await alle('tickets')).length === vorher.size + 4, r.text);

const zwei = { tickets: [{ titel: 'Rollladen klemmt', ort: 'Zimmer 405' }] };
await Promise.all([ruf('tickets_anlegen', zwei), ruf('tickets_anlegen', zwei)]);
check('zweimal gleichzeitig gesendet → ein Ticket', (await alle('tickets')).filter((x) => x.title === 'Rollladen klemmt').length === 1);

const anzahl = async () => (await alle('tickets')).length;
const n = await anzahl();
r = await ruf('tickets_anlegen', { tickets: [{ titel: 'Fenster putzen', ort: 'Zimmer 301' }, { titel: 'Tür klemmt', ort: 'Flur' }] });
check('fehlender Bereich: Rückfrage, nichts gespeichert', r.err && /fehlt der Bereich/.test(r.text) && (await anzahl()) === n, r.text);
r = await ruf('tickets_anlegen', { tickets: [{ titel: 'Tür klemmt', ort: 'Zimmer 301', bearbeiter: 'Bernd' }] });
check('unbekannte Person: nichts gespeichert', r.err && /nicht bekannt/.test(r.text) && (await anzahl()) === n);
r = await ruf('tickets_anlegen', { tickets: [{ titel: 'Tür klemmt', ort: 'Zimmer 301', faellig_am: '2020-01-01' }] });
check('Termin in der Vergangenheit abgelehnt', r.err && (await anzahl()) === n);
r = await ruf('tickets_anlegen', { tickets: [{ titel: '230 Volt Steckdose ohne Strom', ort: 'Flur' }] });
check('Zahl im Titel ist kein Zimmer', r.err && /fehlt der Bereich/.test(r.text));

// --- Veranstaltung ---
const fest = { titel: 'Sommerfest', datum: spaeter, von: '14:00', bis: '17:00', ort: 'Kleiner Saal', aufgaben: [
  { zustaendig: 'Heiko', aufgabe: 'Stühle stellen', checkliste: ['40 Stühle', '6 Tische'] }, { zustaendig: 'Jessica' }] };
r = await ruf('veranstaltung_anlegen', fest);
const ev = (await alle('events')).find((x) => x.title === 'Sommerfest');
const et = (await alle('tickets')).filter((x) => x.eventId === ev?.id);
check('Veranstaltung mit zwei Tickets', !r.err && ev?.tasks.length === 2 && et.length === 2, r.text);
check('Tickets am Termin fällig und verknüpft', et.every((x) => x.dueDate === L.isoToDe(spaeter) && ev.tasks.some((a) => a.ticketId === x.id && a.id === x.eventTaskId)));
check('Checkliste am Ticket', et.find((x) => x.title === '[Sommerfest] Stühle stellen')?.eventChecklistItems?.length === 2);
r = await ruf('veranstaltung_anlegen', fest);
check('gleiche Veranstaltung nicht doppelt', r.err && (await alle('events')).filter((x) => x.title === 'Sommerfest').length === 1);

// --- Überfällig ---
const basis = { ...mit('Wasserhahn tropft'), dueDate: '01.12.2026' };
await writeDoc('tickets/39001', { ...basis, id: '39001', title: 'Tor <b>klemmt</b>', status: 'Überfällig' }, null);
await writeDoc('tickets/39002', { ...basis, id: '39002', title: 'Geparkt', status: 'Zurückgestellt' }, null);
r = await ruf('ueberfaellige_anzeigen');
check('Überfälligenliste ohne Geparkte', /39001/.test(r.text) && !/39002/.test(r.text) && /Heiko Saupert \(\d+\)/.test(r.text), r.text);

const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const db = getFirestore(initializeApp({ projectId: PROJECT }, 'test'), DB);
await writeDoc('app_data/facility-management-users', { value: abwesend.map((u) => ({ ...u, email: `${u.id}@example.org` })) }, null);
const mails = [];
const send = async (m) => { mails.push(m); };
const werktag = { iso: '2026-12-16' }, samstag = { iso: '2026-12-19' }, weihnachten = { iso: '2026-12-25' };
for (const u of users) await loeschen(`mail_server/ueberfaellig-${werktag.iso}-${u.id}`);
await sendeUeberfaelligMails(db, send, samstag); await sendeUeberfaelligMails(db, send, weihnachten);
check('keine Mail am Wochenende und Feiertag', mails.length === 0);
await sendeUeberfaelligMails(db, send, werktag);
const m = mails.find((x) => x.to === 'user-2@example.org');
check('eine Mail an Heiko mit fetter Aufforderung', mails.filter((x) => x.to === 'user-2@example.org').length === 1 && /font-weight:bold[^>]*>Handlungsbedarf: Du hast/.test(m.htmlContent) && m.htmlContent.includes('seit 15 Tagen'));
check('HTML im Titel entschärft, Geparktes fehlt', m?.htmlContent.includes('&lt;b&gt;') && !m.htmlContent.includes('Geparkt'));
const k = mails.length;
await sendeUeberfaelligMails(db, send, werktag);
check('zweiter Lauf am selben Tag sendet nichts', mails.length === k);
check('Einzahl stimmt', baueMail('Heiko S', [{ t: { id: '1', title: 'x', area: 'y' }, tage: 1 }]).subject === 'Handlungsbedarf: 1 überfälliger Auftrag');

// --- Regeln identisch mit App.tsx ---
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const teil = (von, bis) => app.slice(app.indexOf(von), app.indexOf(bis));
const js = transformSync(teil('const getRlpHolidays', 'const reactiveDueDateAfterCalendarDaysFromEntry') + teil('const keywordMatchesText', 'const safeJSONParse'), { loader: 'ts' }).code;
const A = new Function('Role', 'AvailabilityStatus', 'Status', `${js}; return { addWorkdays, assignTicket, inferCategoryFromText };`)(
  { Technician: 'techniker', Housekeeping: 'hauswirtschaft' }, { Available: 'Verfügbar', OnLeave: 'Abwesend' }, { Abgeschlossen: 'Abgeschlossen' });
const isoLokal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
let gleich = true;
for (let i = 0; i < 800; i++) {
  const iso = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
  const [y, mo, d] = iso.split('-').map(Number);
  if (isoLokal(A.addWorkdays(new Date(y, mo - 1, d), 2)) !== L.plusWerktage(iso, 2)) gleich = false;
}
check('Werktage identisch mit App.tsx (800 Tage)', gleich);
const regeln = [{ keyword: 'lampe, licht', categoryId: 'c1', assignees: ['Heiko Saupert', 'Ali Najafi', 'Jessica Geibel'] }, { keyword: 'fenster', categoryId: 'c2', assignees: [] }];
const gelernt = { kommode: { 'Jessica Geibel': 3, 'Heiko Saupert': 1 }, regal: { 'Heiko Saupert': 3 }, tisch: { 'Ali Najafi': 9 }, stuhl: { 'Heiko Saupert': 1 } };
const last = [{ technician: 'Heiko Saupert', status: 'Offen' }];
const texte = ['Lampe defekt', 'Lampenschirm fehlt', 'Fenster dreckig', 'Kommode weg', 'Kommode und Regal', 'Tisch kaputt', 'Stuhl kaputt', 'Nichts davon', 'Licht. flackert'];
check('Zuweisung und Kategorie identisch mit App.tsx', texte.every((title) =>
  A.assignTicket({ title }, abwesend, last, regeln, gelernt) === L.assignTicket({ title }, abwesend, last, regeln, gelernt)
  && A.inferCategoryFromText(title, regeln, '') === L.inferCategoryFromText(title, regeln)));

// aufräumen
for (const x of await alle('tickets')) if (!vorher.has(x.id)) await loeschen(`tickets/${x.id}`);
if (ev) await loeschen(`events/${ev.id}`);
for (const u of users) await loeschen(`mail_server/ueberfaellig-${werktag.iso}-${u.id}`);
await writeDoc('app_data/facility-management-locations', ausgangOrte, null);
await writeDoc('app_data/facility-management-users', { value: users }, null);
console.log(fehler ? `\n${fehler} Prüfung(en) fehlgeschlagen.` : '\nAlle Prüfungen bestanden.');
process.exit(fehler ? 1 : 0);
