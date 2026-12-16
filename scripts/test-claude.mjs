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

const URL_ = `http://${process.env.FUNCTIONS_EMULATOR_HOST || '127.0.0.1:5001'}/${PROJECT}/europe-west3/claudeConnector`;
const roh = (body, key = 'drk_test', method = 'POST') => fetch(URL_, {
  method, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  body: method === 'POST' ? JSON.stringify(body) : undefined,
});
const rpc = async (method, params = {}) => (await (await roh({ jsonrpc: '2.0', id: 1, method, params })).json());
const ruf = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); return { text: r.result?.content?.[0]?.text || JSON.stringify(r), err: !!r.result?.isError || !!r.error }; };

// Anmeldung wie Claude: registrieren, Formular absenden, Code tauschen
const { createHash, randomBytes } = await import('node:crypto');
const CB = 'https://claude.ai/api/mcp/auth_callback';
const anfrage = (verifier, mehr = {}) => ({ response_type: 'code', client_id: 'claude', redirect_uri: CB, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's"1', ...mehr });
const form = (pfad, daten) => fetch(URL_ + pfad, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(daten) });
const einloggen = async (name, passwort = 'Test-1234') => {
  const v = randomBytes(32).toString('base64url');
  const r = await form('/claude/authorize', { ...anfrage(v), name, passwort });
  const ziel = r.headers.get('location');
  return { v, status: r.status, html: ziel ? '' : await r.text(), ziel, code: ziel && new URL(ziel).searchParams.get('code') };
};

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

// --- Anmeldung mit dem Haustechnik-Konto ---
const { loginEmailFor } = require('./userAdmin.js');
for (const [name, role] of [['Carlo', 'admin'], ['Heiko Saupert', 'techniker']]) {
  const r = await (await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099'}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: loginEmailFor(name), password: 'Test-1234', returnSecureToken: true }) })).json();
  await writeDoc(`users/${r.localId}`, { name, role, active: true }, null);
}
const offen = await roh({}, null);
check('401 nennt die Anmelde-Beschreibung', /resource_metadata="https:\/\/drk-facility-dashboard\.web\.app\/\.well-known\/oauth-protected-resource\/claude"/.test(offen.headers.get('www-authenticate') || ''));
const prm = await (await fetch(`${URL_}/.well-known/oauth-protected-resource/claude`)).json();
const asm = await (await fetch(`${URL_}/.well-known/oauth-authorization-server`)).json();
check('Beschreibungen vollständig', prm.resource === 'https://drk-facility-dashboard.web.app/claude' && prm.authorization_servers[0] === asm.issuer && asm.code_challenge_methods_supported[0] === 'S256' && !!asm.registration_endpoint);
const reg = (u) => fetch(`${URL_}/claude/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [u] }) });
check('Claude darf sich registrieren, Fremde nicht', (await reg(CB)).status === 201 && (await reg('https://boese.example/cb')).status === 400);
const zeige = (q) => fetch(`${URL_}/claude/authorize?${new URLSearchParams(q)}`, { redirect: 'manual' });
check('fremde Rückleitung abgelehnt, ohne Weiterleitung', (await zeige(anfrage('x', { redirect_uri: 'https://boese.example/cb' }))).status === 400);
check('ohne PKCE abgelehnt', (await zeige(anfrage('x', { code_challenge_method: 'plain' }))).status === 400);
const fseite = await (await zeige(anfrage('x', { state: '"><script>1</script>' }))).text();
check('Formular erscheint, Eingaben entschärft', fseite.includes('Anmelden und verbinden') && !fseite.includes('<script>'));
let a = await einloggen('Carlo', 'falsch-1');
check('falsches Passwort abgelehnt', a.status === 401 && !a.code && /ungültig/.test(a.html) && !a.html.includes('falsch-1'));
a = await einloggen('Heiko Saupert');
check('Techniker abgelehnt', a.status === 401 && !a.code && /nur für Administratoren/.test(a.html));
a = await einloggen('Carlo');
check('Admin: zurück zu Claude mit Code', a.status === 303 && a.ziel.startsWith(CB) && !!a.code && new URL(a.ziel).searchParams.get('state') === 's"1', a.html.slice(0, 200));
const tausch = (c, v) => form('/claude/token', { grant_type: 'authorization_code', code: c, code_verifier: v, redirect_uri: CB, client_id: 'claude' });
check('Code mit falschem Nachweis wertlos', (await tausch(a.code, 'falsch')).status === 400 && (await tausch(a.code, a.v)).status === 400);
a = await einloggen('carlo');
const tk = await (await tausch(a.code, a.v)).json();
check('Code gegen Token getauscht, nur einmal', !!tk.access_token && !!tk.refresh_token && (await tausch(a.code, a.v)).status === 400);
const liste = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tickets_anlegen', arguments: { tickets: [{ titel: 'Anmeldetest', ort: 'Zimmer 103' }] } } };
check('Anlegen mit Token', (await roh(liste, tk.access_token)).status === 200);
const at = (await alle('tickets')).find((x) => x.title === 'Anmeldetest');
check('Melder ist die angemeldete Person', at?.reporter === 'Carlo', at?.reporter);
if (at) await loeschen(`tickets/${at.id}`);
check('Refresh-Token ist kein Zugriffstoken', (await roh(liste, tk.refresh_token)).status === 401);
const neu = (r) => form('/claude/token', { grant_type: 'refresh_token', refresh_token: r, client_id: 'claude' });
const tk2 = await (await neu(tk.refresh_token)).json();
check('Verlängern liefert neue Tokens', !!tk2.access_token && tk2.refresh_token !== tk.refresh_token && (await roh({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, tk2.access_token)).status === 200);
check('Tokens nicht im Klartext gespeichert', !JSON.stringify(await (await fetch(`${FS_BASE}/claude_auth?pageSize=300`, { headers: owner })).json()).includes(tk2.access_token));
const abl = createHash('sha256').update(tk.access_token).digest('hex');
await writeDoc(`claude_auth/${abl}`, { ...(await getDocRaw(`claude_auth/${abl}`)).data, bis: Date.now() - 1 }, null);
check('abgelaufenes Token abgelehnt', (await roh(liste, tk.access_token)).status === 401);
const uid = (await getDocRaw(`claude_auth/${createHash('sha256').update(tk2.access_token).digest('hex')}`)).data.uid;
const profil = (await getDocRaw(`users/${uid}`)).data;
await writeDoc(`users/${uid}`, { ...profil, active: false }, null);
check('gesperrtes Konto verliert Zugang sofort', (await roh(liste, tk2.access_token)).status === 401 && (await neu(tk2.refresh_token)).status === 400);
await writeDoc(`users/${uid}`, profil, null);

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
