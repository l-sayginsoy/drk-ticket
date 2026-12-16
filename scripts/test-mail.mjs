// Test der Cloud Functions sendBrevoMail/checkBrevoHealth gegen die LOKALEN Emulatoren. Es geht nie eine echte Mail raus:
// Im Emulator sendet die Function an die Brevo-Attrappe (Port 5999), die dieses Skript startet.
// Voraussetzung wie bei test-user-admin.mjs: Emulatoren laufen, seed-emulator + migrate-auth konten --emulator.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
process.argv.push('--emulator');
const { writeDoc, getDocRaw, WEB_API_KEY, PROJECT, DB, FS_BASE } = await import('./lib/live.mjs');
const { buildConfirmationMail } = createRequire(import.meta.url)('../functions/portalMail.js');

const PW = 'Test-1234';
let fehler = 0;
const check = (name, cond, extra = '') => { if (!cond) fehler++; console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ' – ' + extra : ''}`); };

// --- Brevo-Attrappe ---
const mails = [];
let brevoKaputt = false;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (brevoKaputt) { res.statusCode = 500; return res.end('{"message":"Attrappe: Ausfall"}'); }
    if (req.method === 'POST') mails.push(JSON.parse(body));
    res.end('{"messageId":"attrappe"}');
  });
});
await new Promise((ok) => server.listen(5999, '127.0.0.1', ok));

const login = async (email) => (await (await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=test', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW, returnSecureToken: true }),
})).json()).idToken;
const call = async (token, data, fn = 'sendBrevoMail') => {
  const vorher = mails.length;
  const r = await fetch(`http://127.0.0.1:5001/${PROJECT}/europe-west3/${fn}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ data }),
  });
  const j = await r.json();
  return { ok: !j.error, status: j.error?.status, ...j.result, neu: mails.slice(vorher) };
};
let nr = 41000 + Math.floor(Math.random() * 50000);
const angelegt = [];
const ticket = async (extra = {}) => {
  const id = String(nr++);
  angelegt.push(`tickets/${id}`, `mail_server/ticket-${id}`);
  await writeDoc(`tickets/${id}`, { id, title: 'Wasserhahn <b>tropft</b>', reporter: 'Erika Muster', reporter_email: `melder-${id}@example.org`, status: 'Offen',
    ticketType: 'reactive', description: '', area: 'Schlosspark', location: 'Test', priority: 'Mittel', technician: 'N/A', entryDate: '17.11.2026', entryTime: '09:00', dueDate: '20.11.2026', notes: [], photos: [], ...extra }, 'neu');
  return id;
};
const tag = `mail_server/tag-${new Date().toISOString().slice(0, 10)}`;
await writeDoc(tag, { total: 0, recipients: {} }, null);

// --- 1) Fremde ohne Anmeldung ---
const boese = { to: 'opfer@example.org', subject: 'Rechnung', htmlContent: '<p>Betrug</p>', textContent: 'Betrug' };
let r = await call(null, boese);
check('freie Mail ohne Anmeldung abgelehnt', !r.ok && r.status === 'PERMISSION_DENIED' && r.neu.length === 0, r.status);
r = await call(null, { kind: 'ticket_created', ticketId: '99999' });
check('Bestätigung für unbekanntes Ticket abgelehnt', !r.ok && r.neu.length === 0, r.status);
r = await call(null, { kind: 'ticket_created', ticketId: '../users/x' });
check('ungültige Ticketnummer abgelehnt', !r.ok && r.status === 'PERMISSION_DENIED', r.status);
r = await call(null, {}, 'checkBrevoHealth');
check('Brevo-Prüfung ohne Anmeldung abgelehnt', !r.ok && r.status === 'PERMISSION_DENIED', r.status);

// --- 2) Melder: Bestätigung zum eigenen Ticket ---
let id = await ticket();
r = await call(null, { kind: 'ticket_created', ticketId: id, ...boese });
const m = r.neu[0];
check('Bestätigung geht an die Adresse im Ticket, mitgeschickter Empfänger/Text wird ignoriert',
  r.ok && r.neu.length === 1 && m.to.length === 1 && m.to[0].email === `melder-${id}@example.org` && m.subject === `Ihre Meldung wurde erfasst – Ticket ${id}` && !JSON.stringify(m).includes('Betrug'), r.status);
check('HTML im Betreff wird entschärft', !!m && m.htmlContent.includes('&lt;b&gt;tropft') && !m.htmlContent.includes('<b>tropft'));
r = await call(null, { kind: 'ticket_created', ticketId: id });
check('zweite Bestätigung zum selben Ticket abgelehnt', !r.ok && r.status === 'ALREADY_EXISTS' && r.neu.length === 0, r.status);

id = await ticket();
const parallel = await Promise.all([1, 2, 3, 4].map(() => call(null, { kind: 'ticket_created', ticketId: id })));
check('vier gleichzeitige Aufrufe → genau eine Mail', parallel.filter((x) => x.ok).length === 1 && mails.filter((x) => x.subject.includes(id)).length === 1);

id = await ticket();
r = await call(null, { to: 'opfer@example.org', subject: `Ihre Meldung wurde erfasst – Ticket ${id}`, htmlContent: 'Betrug', textContent: 'Betrug' });
check('noch nicht neu geladene Portal-Seite: Bestätigung kommt an, aber nur aus dem Ticket', r.ok && r.neu[0]?.to[0].email === `melder-${id}@example.org` && !JSON.stringify(r.neu).includes('Betrug'), r.status);

id = await ticket({ reporter_email: 'a@example.org, b@example.org' });
r = await call(null, { kind: 'ticket_created', ticketId: id });
check('mehrere Adressen in einem Feld abgelehnt', !r.ok && r.status === 'FAILED_PRECONDITION' && r.neu.length === 0, r.status);

id = await ticket();
brevoKaputt = true;
r = await call(null, { kind: 'ticket_created', ticketId: id });
brevoKaputt = false;
const r2 = await call(null, { kind: 'ticket_created', ticketId: id });
check('nach Brevo-Ausfall ist ein neuer Versuch möglich', !r.ok && r2.ok && r2.neu.length === 1, r.status);

// --- 3) Tagesgrenzen ---
let gesendet = 0;
for (let i = 0; i < 12; i++) if ((await call(null, { kind: 'ticket_created', ticketId: await ticket({ reporter_email: 'Viel@example.org' }) })).ok) gesendet++;
check('höchstens 10 Bestätigungen pro Adresse und Tag', gesendet === 10, String(gesendet));
check('Zähler speichert keine Adresse im Klartext', !JSON.stringify((await getDocRaw(tag)).data).toLowerCase().includes('example.org'));
await writeDoc(tag, { total: 100, recipients: {} }, null);
r = await call(null, { kind: 'ticket_created', ticketId: await ticket() });
check('Gesamtgrenze von 100 pro Tag greift', !r.ok && r.status === 'RESOURCE_EXHAUSTED' && r.neu.length === 0, r.status);

// --- 4) Angemeldete Mitarbeitende: unverändert ---
for (const [wer, email] of [['Techniker', 'heiko.saupert'], ['Hauswirtschaft', 'jessica.geibel'], ['Admin', 'carlo']]) {
  const token = await login(`${email}@haustechnik.local`);
  r = await call(token, { to: 'melder@example.org', subject: 'Neuigkeit', htmlContent: '<p>Hallo</p>', textContent: 'Hallo' });
  check(`${wer} kann weiter Mails senden (auch bei erreichter Portal-Grenze)`, r.ok && r.neu.length === 1 && r.neu[0].to[0].email === 'melder@example.org' && r.neu[0].htmlContent === '<p>Hallo</p>', r.status);
}
const carlo = await login('carlo@haustechnik.local');
r = await call(carlo, {}, 'checkBrevoHealth');
check('Admin: Brevo-Prüfung funktioniert', r.ok, r.status);

// Konto ohne Rollenprofil (selbst angelegt) hat keine Rechte
const fremd = (await (await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=test', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `fremd-${Date.now()}@example.org`, password: PW, returnSecureToken: true }),
})).json()).idToken;
r = await call(fremd, boese);
check('Konto ohne Rollenprofil abgelehnt', !!fremd && !r.ok && r.status === 'PERMISSION_DENIED' && r.neu.length === 0, r.status);

// --- 5) Merker sind für Browser gesperrt ---
const direkt = await fetch(`http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/${DB}/documents/${tag}?key=${WEB_API_KEY}`);
const direktStaff = await fetch(`http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/${DB}/documents/${tag}`, { headers: { Authorization: `Bearer ${carlo}` } });
check('mail_server/ ist für Browser nicht lesbar', direkt.status === 403 && direktStaff.status === 403, `${direkt.status}/${direktStaff.status}`);

// --- 6) Vorlage auf dem Server sieht aus wie die in der App ---
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const teil = app.slice(app.indexOf('const DRK_TICKET_PORTAL_URL'), app.indexOf('type SendDrkBrevoMailOpts'));
const js = transformSync(teil, { loader: 'ts' }).code;
const vorlage = new Function(`${js}; return { html: buildDrkBrevoHtml, text: buildDrkBrevoPlainText };`)();
const p = { kind: 'ticket_created', ticketId: '34567', title: 'Tür "A" & <B>' };
const srv = buildConfirmationMail(p.ticketId, p.title);
check('Vorlage identisch mit App.tsx (HTML und Text)', srv.htmlContent === vorlage.html(p) && srv.textContent === vorlage.text(p));

// aufräumen, damit der Browser-Test (e2e-emulator.mjs) danach mit sauberen Daten läuft
for (const pfad of [...angelegt, tag]) await fetch(`${FS_BASE}/${pfad}`, { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
server.close();
console.log(fehler ? `\n${fehler} Prüfung(en) fehlgeschlagen.` : '\nAlle Prüfungen bestanden.');
process.exit(fehler ? 1 : 0);
