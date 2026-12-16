// Test des KI-Sprechfelds (Function portalSpracheAuswerten + Portal im Browser) gegen die LOKALEN Emulatoren.
// Die echte KI wird nie gefragt: Im Emulator geht die Function an die Attrappe (Port 5998), die dieses Skript startet.
// Voraussetzung: Emulatoren laufen, node scripts/seed-emulator.mjs --emulator, node scripts/migrate-auth.mjs konten --emulator,
// Vite mit VITE_USE_EMULATORS=1 auf Port 5190 (wie bei e2e-emulator.mjs). Bilder: SPRECHFELD_BILDER=/pfad
import { createServer } from 'node:http';
import puppeteer from 'puppeteer';
process.argv.push('--emulator');
const { writeDoc, getDocRaw, PROJECT, FS_BASE } = await import('./lib/live.mjs');
const URL_ = process.env.E2E_URL || 'http://localhost:5190';
const BILDER = process.env.SPRECHFELD_BILDER;

let fehler = 0;
const check = (name, cond, extra = '') => { if (!cond) fehler++; console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ' – ' + extra : ''}`); };
const gleich = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- KI-Attrappe und Brevo-Attrappe ---
const anfragen = [];
let ki = {};
let modus = 'ok';
const kiServer = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    anfragen.push({ url: req.url, body: JSON.parse(body) });
    res.setHeader('Content-Type', 'application/json');
    if (modus === 'haengt') { modus = 'ok'; return; } // diese eine Anfrage bekommt nie eine Antwort
    if (modus === 'kaputt') { res.statusCode = 500; return res.end('{}'); }
    const text = modus === 'unsinn' ? 'Gerne! Hier ist' : JSON.stringify(ki);
    res.end(JSON.stringify({ candidates: [{ finishReason: modus === 'abbruch' ? 'MAX_TOKENS' : 'STOP', content: { parts: [{ text }] } }] }));
  });
});
await new Promise((ok) => kiServer.listen(5998, '127.0.0.1', ok));
const brevo = createServer((req, res) => { req.resume(); res.setHeader('Content-Type', 'application/json'); res.end('{"messageId":"attrappe"}'); });
await new Promise((ok) => brevo.listen(5999, '127.0.0.1', ok));

const call = async (data) => {
  const j = await (await fetch(`http://127.0.0.1:5001/${PROJECT}/europe-west3/portalSpracheAuswerten`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data }),
  })).json();
  return { ok: !j.error, status: j.error?.status, daten: j.result };
};
const tag = `mail_server/ki-${new Date().toISOString().slice(0, 10)}`;
await writeDoc(tag, { total: 0 }, null);
const oeffentlich = (await getDocRaw('app_data/portal-public')).data;
const ORTE = ['Schlosspark', 'Ebertpark', 'Rheinufer', 'An den Seen', 'Küche', 'Untergeschoss'];
await writeDoc('app_data/portal-public', { ...oeffentlich, value: { ...oeffentlich.value, locations: ORTE } }, null);

const SATZ = 'Ich bin Erika Muster in der Lagerhalle im Untergeschoss ist die Lampe kaputt';
const GUT = { name: 'Erika Muster', standort: 'Untergeschoss', stelle: 'Lagerhalle', betreff: 'Lampe defekt', beschreibung: 'In der Lagerhalle ist die Lampe kaputt.' };

// ---------- 1) Cloud Function ----------
ki = GUT;
let r = await call({ text: SATZ });
check('Satz ohne Anmeldung → alle fünf Angaben', r.ok && gleich(r.daten, GUT), r.status);
const a = anfragen.at(-1);
check('KI-Anfrage geht an den EU-Standort, Standorte kommen aus der echten Liste',
  a.url.includes('/locations/eu/') && gleich(a.body.generationConfig.responseSchema.properties.standort.enum, [...ORTE, 'unbekannt']));

ki = { ...GUT, reporter_email: 'x@example.org', email: 'x@example.org', extra: 1 };
r = await call({ text: SATZ });
check('E-Mail und fremde Felder der KI werden verworfen', r.ok && gleich(Object.keys(r.daten), Object.keys(GUT)) && !JSON.stringify(r.daten).includes('@'));
ki = { ...GUT, name: 'Max Erfunden', standort: 'Mondbasis' };
r = await call({ text: SATZ });
check('nicht gesagter Name und unbekannter Standort werden leer', r.ok && r.daten.name === '' && r.daten.standort === '');
ki = { ...GUT, name: 5, stelle: null, betreff: ['x'], beschreibung: {} };
r = await call({ text: SATZ });
check('falsche Datentypen werden leer, Beschreibung = gesprochener Text', r.ok && r.daten.name === '' && r.daten.stelle === 'Untergeschoss' && r.daten.betreff === '' && r.daten.beschreibung === SATZ);
for (const [nr, ort] of [['112', 'Schlosspark'], ['214', 'Ebertpark'], ['305', 'Rheinufer'], ['401', 'An den Seen']]) {
  ki = { ...GUT, name: '', standort: 'unbekannt', stelle: `Zimmer ${nr}` };
  r = await call({ text: `In Zimmer ${nr} tropft der Wasserhahn` });
  check(`Zimmer ${nr} → ${ort}`, r.daten?.standort === ort, r.daten?.standort);
}
ki = { ...GUT, name: '', standort: 'unbekannt', stelle: 'Zimmer 112 Bad' };
r = await call({ text: 'Im Zimmer hundertzwölf im Bad ist der Spiegel locker' });
check('ausgesprochene Zimmernummer → Standort', r.daten?.standort === 'Schlosspark', r.daten?.standort);
ki = { ...GUT, standort: 'Ebertpark', stelle: 'Zimmer Bad' };
r = await call({ text: 'Ebertpark im Zimmer im Bad ist das Licht kaputt' });
check('„Zimmer Bad“ ohne Nummer → „Bad“', r.daten?.stelle === 'Bad', r.daten?.stelle);
ki = { ...GUT, standort: 'Ebertpark', stelle: '' };
r = await call({ text: 'Im Ebertpark ist das Licht kaputt' });
check('Wohnbereich ohne Raum → Raum bleibt offen', r.daten?.stelle === '', r.daten?.stelle);
ki = { ...GUT, standort: 'Küche' };
r = await call({ text: 'In der Küche unter Zimmer 214 tropft es' });
check('ausdrücklich genannter Standort geht vor Zimmernummer', r.daten?.standort === 'Küche');

for (const m of ['kaputt', 'unsinn', 'abbruch']) {
  modus = m;
  r = await call({ text: SATZ });
  check(`KI ${m} → sauberer Fehler`, !r.ok && r.status === 'UNAVAILABLE', r.status);
}
modus = 'haengt';
ki = GUT;
const tHaengt = Date.now();
r = await call({ text: SATZ });
check('eine Anfrage hängt → zweite liefert nach gut 2 Sekunden', r.ok && gleich(r.daten, GUT) && Date.now() - tHaengt < 4000, `${Date.now() - tHaengt} ms`);
modus = 'ok';
let vorher = anfragen.length;
for (const text of ['', 'abc', 'x'.repeat(2001), { a: 1 }, undefined]) {
  r = await call({ text });
  check(`Eingabe abgelehnt (${typeof text} ${text?.length ?? ''})`, !r.ok && r.status === 'INVALID_ARGUMENT', r.status);
}
check('abgelehnte Eingaben kosten nichts', anfragen.length === vorher);
await writeDoc(tag, { total: 599 }, null);
r = await call({ aufwaermen: true });
check('Aufwärmen geht und fragt die KI nicht', r.ok && anfragen.length === vorher, r.status);
const viele = await Promise.all([1, 2, 3, 4].map(() => call({ text: SATZ })));
check('Tagesgrenze 600 hält auch bei gleichzeitigen Aufrufen', viele.filter((x) => x.ok).length === 1 && anfragen.length === vorher + 1, viele.map((x) => x.status || 'ok').join(','));
await writeDoc(tag, { total: 0 }, null);

// ---------- 2) Portal im Browser ----------
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
const warte = (ms) => new Promise((ok) => setTimeout(ok, ms));
const angelegt = [];
const BEKANNT = [
  { reporter: 'Erika Muster', reporter_email: 'e.muster@example.org' },
  { reporter: 'Bernd Beispiel', reporter_email: 'bernd@example.org' },
];
/** Seite mit nachgebauter Spracherkennung: start() liefert `satz`, stop() beendet wie der Browser über onend. */
const seite = async ({ viewport, satz = SATZ, bekannt = [], mikrofon = 'ok', pause = false }) => {
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport(viewport);
  p.fehler = [];
  p.on('pageerror', (e) => p.fehler.push(e.message));
  p.on('dialog', (d) => d.accept());
  await p.evaluateOnNewDocument((satz, bekannt, mikrofon, pause) => {
    localStorage.setItem('facility-management-reporter-profile', JSON.stringify(bekannt));
    window.__satz = satz; window.__laeuft = 0;
    class Erkennung {
      start() {
        window.__laeuft++;
        if (mikrofon !== 'ok') { setTimeout(() => { this.onerror?.({ error: mikrofon }); this.ende(); }, 20); return; }
        const teile = window.__satz.split(' ');
        const erg = (t, isFinal) => ({ resultIndex: 0, results: [Object.assign([{ transcript: t }], { isFinal })] });
        if (pause) { setTimeout(() => this.onresult?.(erg(window.__satz, true)), 20); return; } // alles erkannt, Person macht Pause
        setTimeout(() => this.onresult?.(erg(teile.slice(0, 3).join(' '), false)), 20);
        this.rest = () => this.onresult?.(erg(window.__satz, true)); // letztes Ergebnis kommt erst NACH stop()
      }
      ende() { window.__laeuft--; this.onend?.(); }
      stop() { if (pause) { setTimeout(() => this.ende(), 3000); return; } setTimeout(() => { this.rest?.(); this.ende(); }, 50); }
      abort() { window.__laeuft--; }
    }
    window.SpeechRecognition = window.webkitSpeechRecognition = mikrofon === 'fehlt' ? undefined : Erkennung;
  }, satz, bekannt, mikrofon, pause);
  await p.goto(URL_, { waitUntil: 'networkidle2' });
  await klick(p, 'Meldung erfassen');
  await p.waitForSelector('#sprechfeld-text');
  return p;
};
const klick = async (p, text) => {
  const el = (await p.waitForFunction((t) => [...document.querySelectorAll('button')].find((b) => b.offsetParent && b.innerText.includes(t)), { timeout: 15000 }, text)).asElement();
  await el.click();
};
const sprich = async (p) => { await klick(p, 'Jetzt sprechen'); await warte(100); await klick(p, 'Fertig gesprochen'); };
const werte = (p) => p.evaluate(() => Object.fromEntries(['reporter', 'area', 'location', 'title', 'description', 'reporter_email'].map((k) => [k, document.getElementById(`feld-${k}`).value])));
const rot = (p) => p.$$eval('[aria-invalid="true"]', (l) => l.map((e) => e.id.replace('feld-', '')).join(','));
const hat = (p, t, ms = 8000) => p.waitForFunction((x) => document.body.innerText.includes(x), { timeout: ms }, t).then(() => true, () => false);
const vorschlaege = (p) => p.$$eval('.melder-vorschlaege li .mv-mail', (l) => l.map((e) => e.textContent));
const bild = async (p, name) => { if (BILDER) await p.screenshot({ path: `${BILDER}/${name}.png` }); };
const tippe = async (p, sel, t) => { await p.focus(sel); await p.keyboard.type(t); };
const ticketAnzahl = async () => ((await (await fetch(`${FS_BASE}/tickets?pageSize=300`, { headers: { Authorization: 'Bearer owner' } })).json()).documents || []).length;

const HANDY = { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const PC = { width: 1400, height: 900 };

for (const [geraet, viewport] of [['Handy', HANDY], ['Computer', PC]]) {
  ki = GUT;
  const p = await seite({ viewport, bekannt: BEKANNT });
  await bild(p, `${geraet}-1-start`);
  check(`${geraet}: leeres Formular ohne rote Rahmen`, (await rot(p)) === '');
  await sprich(p);
  await hat(p, 'Bitte kurz prüfen');
  let w = await werte(p);
  check(`${geraet}: Einsprechen füllt Name, Standort, Stelle, Betreff, Beschreibung`,
    w.reporter === GUT.name && w.area === GUT.standort && w.location === GUT.stelle && w.title === GUT.betreff && w.description === GUT.beschreibung, JSON.stringify(w));
  check(`${geraet}: letzter Teil nach „Fertig gesprochen" ging mit`, anfragen.at(-1).body.contents[0].parts[0].text === SATZ);
  check(`${geraet}: E-Mail bleibt leer, obwohl die Person bekannt ist`, w.reporter_email === '');
  check(`${geraet}: kein seitliches Überlaufen`, await p.evaluate(() => { const f = document.querySelector('.portal-form'); return f.scrollWidth <= f.clientWidth; }));
  await bild(p, `${geraet}-2-erkannt`);
  check(`${geraet}: nur die fehlende E-Mail hat einen roten Rahmen`, (await rot(p)) === 'reporter_email', await rot(p));

  const davor = await ticketAnzahl();
  await klick(p, 'Meldung senden');
  check(`${geraet}: ohne E-Mail wird nicht gesendet`, await hat(p, 'E-Mail-Adresse ist ein Pflichtfeld') && (await ticketAnzahl()) === davor);
  await warte(700);
  await tippe(p, '#feld-reporter_email', 'b');
  check(`${geraet}: ein Buchstabe im E-Mail-Feld → Vorschlag`, gleich(await vorschlaege(p), ['bernd@example.org']), String(await vorschlaege(p)));
  await bild(p, `${geraet}-3-email`);
  await p.keyboard.press('Backspace');
  await warte(100);
  await klick(p, 'übernehmen');
  w = await werte(p);
  check(`${geraet}: passende Adresse mit einem Tipp übernommen, Rahmen weg`, w.reporter_email === 'e.muster@example.org' && (await rot(p)) === '');
  await klick(p, 'Meldung senden');
  check(`${geraet}: Meldung gesendet`, await hat(p, 'Meldung erfolgreich gesendet'));
  const id = await p.$eval('.success-ticket-id', (e) => e.textContent);
  angelegt.push(id);
  const t = (await getDocRaw(`tickets/${id}`))?.data;
  check(`${geraet}: Ticket richtig gespeichert, Zuweisung macht weiter der Mitarbeiter-Browser`,
    t?.reporter === GUT.name && t.reporter_email === 'e.muster@example.org' && t.area === GUT.standort && t.technician === 'N/A' && t.portalIntakePending === true);
  check(`${geraet}: keine Skriptfehler`, p.fehler.length === 0, p.fehler.join('|'));
  await p.browserContext().close();
}

// Vorschläge im Namensfeld, Auswahl im E-Mail-Feld
let p = await seite({ viewport: PC, bekannt: BEKANNT });
await tippe(p, '#feld-reporter', 'E');
check('ein Buchstabe im Namensfeld → Vorschlag', gleich(await vorschlaege(p), ['e.muster@example.org']), String(await vorschlaege(p)));
await (await p.$('.melder-vorschlaege li')).click();
let w = await werte(p);
check('Vorschlag setzt Name und E-Mail', w.reporter === 'Erika Muster' && w.reporter_email === 'e.muster@example.org');
await tippe(p, '#feld-reporter', 'x');
check('Name von Hand geändert → E-Mail wieder leer', (await werte(p)).reporter_email === '');

// von Hand Korrigiertes bleibt beim erneuten Sprechen stehen
await p.browserContext().close();
p = await seite({ viewport: PC });
ki = GUT;
await sprich(p); await hat(p, 'Bitte kurz prüfen');
await tippe(p, '#feld-title', ' dringend');
await klick(p, 'Meldung senden');
check('ohne bekannte Adresse: Pflichtfeld E-Mail greift', await hat(p, 'E-Mail-Adresse ist ein Pflichtfeld'));
ki = { ...GUT, name: '', betreff: 'Anderer Betreff', beschreibung: 'Neu beschrieben.' };
await klick(p, 'Formular ausfüllen'); await warte(1500);
w = await werte(p);
check('Korrektur von Hand bleibt, Rest wird erneuert', w.title === 'Lampe defekt dringend' && w.description === 'Neu beschrieben.' && w.reporter === GUT.name, JSON.stringify(w));

// Auswertung schon in der Sprechpause
await p.browserContext().close();
p = await seite({ viewport: HANDY, pause: true });
ki = GUT; vorher = anfragen.length;
await klick(p, 'Jetzt sprechen'); await warte(1500);
check('Sprechpause: Auswertung läuft schon, Formular noch unverändert', anfragen.length === vorher + 1 && (await werte(p)).title === '');
const t0 = Date.now();
await klick(p, 'Fertig gesprochen'); await hat(p, 'Bitte kurz prüfen');
check('„Fertig gesprochen“ → sofort ausgefüllt ohne zweite Auswertung', Date.now() - t0 < 600 && anfragen.length === vorher + 1 && (await werte(p)).title === GUT.betreff, `${Date.now() - t0} ms`);

// ohne Namen kein Absenden
await p.browserContext().close();
p = await seite({ viewport: PC });
ki = { ...GUT, name: '' };
await sprich(p); await hat(p, 'Bitte kurz prüfen');
check('Name und E-Mail fehlen → beide rot', (await rot(p)) === 'reporter,reporter_email', await rot(p));
await p.evaluate(() => document.getElementById('feld-reporter_email').scrollIntoView({ block: 'center' })); await warte(400);
await bild(p, 'Computer-5-rahmen');
await tippe(p, '#feld-reporter_email', 'neu@example.org');
const davor = await ticketAnzahl();
await klick(p, 'Meldung senden');
check('ohne Namen wird nicht gesendet', await hat(p, 'Name muss mindestens') && (await ticketAnzahl()) === davor);

// KI fällt aus
await p.browserContext().close();
p = await seite({ viewport: HANDY });
modus = 'kaputt';
await sprich(p);
check('KI-Ausfall: Hinweis erscheint', await hat(p, 'klappt gerade nicht'));
check('KI-Ausfall: gesprochener Text steht in der Beschreibung', (await werte(p)).description === SATZ);
await bild(p, 'Handy-4-ausfall');
await klick(p, 'Formular ausfüllen'); await warte(1500);
check('KI-Ausfall zweimal: Text nicht doppelt', (await werte(p)).description === SATZ);
await p.select('#feld-area', 'Küche');
for (const [k, v] of [['location', 'Lager'], ['title', 'Lampe kaputt'], ['reporter', 'Erika Muster'], ['reporter_email', 'erika@example.org']]) await tippe(p, `#feld-${k}`, v);
await klick(p, 'Meldung senden');
check('KI-Ausfall: Formular von Hand voll benutzbar', await hat(p, 'Meldung erfolgreich gesendet'));
angelegt.push(await p.$eval('.success-ticket-id', (e) => e.textContent));
modus = 'ok';

// Browser meldet das Ende der Aufnahme nicht
await p.browserContext().close();
p = await seite({ viewport: PC });
ki = GUT;
await p.evaluate(() => { window.SpeechRecognition.prototype.stop = function () { this.rest?.(); }; });
await sprich(p);
check('Browser meldet kein Aufnahme-Ende: Feld hängt nicht', await hat(p, 'Bitte kurz prüfen') && (await werte(p)).title === GUT.betreff);

// Mikrofon gesperrt / Browser ohne Spracherkennung / Formular während der Aufnahme verlassen
for (const m of ['not-allowed', 'network']) {
  await p.browserContext().close();
  p = await seite({ viewport: PC, mikrofon: m });
  await klick(p, 'Jetzt sprechen');
  check(`Mikrofon ${m}: Hinweis und keine Endlosschleife`, await hat(p, 'den Text eintippen') && (await warte(600), await p.evaluate(() => window.__laeuft)) === 0 && await hat(p, 'Jetzt sprechen'));
}
await p.browserContext().close();
p = await seite({ viewport: PC, mikrofon: 'fehlt' });
ki = GUT;
check('ohne Spracherkennung kein Mikrofon-Knopf', !(await p.$('.mic-gross')));
await tippe(p, '#sprechfeld-text', SATZ);
await klick(p, 'Formular ausfüllen');
check('getippter Satz füllt das Formular genauso', await hat(p, 'Bitte kurz prüfen') && (await werte(p)).area === 'Untergeschoss');
await p.browserContext().close();
p = await seite({ viewport: PC });
vorher = anfragen.length;
await klick(p, 'Jetzt sprechen'); await warte(100);
await p.click('.back-btn-white'); await warte(600);
check('Formular verlassen schaltet das Mikrofon aus', (await p.evaluate(() => window.__laeuft)) === 0 && anfragen.length === vorher && p.fehler.length === 0);
await p.browserContext().close();

// ---------- 3) Team-Bereich: „Neues Ticket“ ----------
await writeDoc('app_data/facility-management-locations', { value: ORTE.map((name, i) => ({ id: `o${i}`, name, isActive: true })), updated_at: 'test' }, null);
const modal = (p) => p.evaluate(() => Object.fromEntries(['reporter', 'area', 'location', 'title', 'description', 'reporter-email'].map((k) => [k, document.getElementById(k).value])));
const rotIntern = (p) => p.$$eval('.modal-form [aria-invalid="true"]', (l) => l.map((e) => e.id).join(','));
for (const [rolle, viewport, name] of [['Techniker', HANDY, 'Heiko Saupert'], ['Admin', PC, 'Carlo']]) {
  p = await seite({ viewport, bekannt: BEKANNT, satz: 'In Zimmer 214 im Bad tropft der Wasserhahn' });
  await p.click('.back-btn-white');
  await klick(p, 'Service-Team & Admin anmelden');
  await klick(p, rolle === 'Admin' ? 'Admin Anmeldung' : 'Anmeldung Service-Team');
  await p.waitForSelector('input[type="password"]');
  if (rolle === 'Admin') await p.type('input[type="text"]', 'carlo'); else await p.select('select', name);
  await p.type('input[type="password"]', 'Test-1234');
  await p.click('button[type="submit"]');
  await p.waitForFunction(() => !document.querySelector('input[type="password"]'), { timeout: 20000 });
  await warte(4000);
  // Hinweis-Fenster zu den Testmeldungen von oben liegen sonst über den Knöpfen
  const ohneHinweise = () => p.waitForFunction(() => !/Kein Bearbeiter gefunden|Neue Meldung eingegangen/.test(document.body.innerText), { timeout: 60000 });
  await ohneHinweise();
  const oeffne = async () => { await p.evaluate(() => { const m = document.querySelector('.mobile-menu-btn'); if (m?.offsetParent || (m && getComputedStyle(m).display !== 'none')) m.click(); }); await warte(500); await p.evaluate(() => [...document.querySelectorAll('button, .nav-item, a')].filter((b) => b.textContent.trim().endsWith('Neues Ticket')).pop().click()); await p.waitForSelector('.modal-form #sprechfeld-text'); await ohneHinweise(); };
  await oeffne(); await warte(500); await bild(p, `Intern-${rolle}-0`);
  check(`${rolle}: Sprechfeld ist da, nichts rot, Standort wie bisher vorbelegt`, (await rotIntern(p)) === '' && (await modal(p)).area === ORTE[0]);

  ki = { name: '', standort: 'Ebertpark', stelle: 'Zimmer 214 Bad', betreff: 'Wasserhahn tropft', beschreibung: 'Im Bad tropft der Wasserhahn.' };
  await sprich(p); await hat(p, 'Bitte kurz prüfen');
  w = await modal(p);
  check(`${rolle}: Einsprechen füllt alles, ohne Namen gilt die angemeldete Person`, w.reporter === name && w.area === 'Ebertpark' && w.location === 'Zimmer 214 Bad' && w.title === 'Wasserhahn tropft' && w.description === ki.beschreibung && w['reporter-email'] === '', JSON.stringify(w));
  check(`${rolle}: kein seitliches Überlaufen, keine roten Rahmen`, (await rotIntern(p)) === '' && await p.evaluate(() => { const f = document.querySelector('.modal-form'); return f.scrollWidth <= f.clientWidth + 8; }));
  await warte(500); await bild(p, `Intern-${rolle}`);
  const vor = await ticketAnzahl();
  await klick(p, 'Ticket speichern'); await warte(2500);
  const alle = (await (await fetch(`${FS_BASE}/tickets?pageSize=300`, { headers: { Authorization: 'Bearer owner' } })).json()).documents;
  const neu = alle.filter((d) => d.fields.title?.stringValue === 'Wasserhahn tropft' && d.fields.reporter?.stringValue === name);
  check(`${rolle}: Ticket gespeichert (E-Mail bleibt freiwillig)`, alle.length === vor + 1 && neu.length === 1 && neu[0].fields.area.stringValue === 'Ebertpark');
  angelegt.push(...neu.map((d) => d.fields.id.stringValue));

  await oeffne();
  ki = { name: 'Erika Muster', standort: 'unbekannt', stelle: 'Flur', betreff: 'Lampe defekt', beschreibung: 'Im Flur ist die Lampe kaputt.' };
  await p.evaluate(() => { window.__satz = 'Erika Muster meldet im Flur ist die Lampe kaputt'; });
  await sprich(p); await hat(p, 'Bitte kurz prüfen');
  w = await modal(p);
  check(`${rolle}: ohne genannten Standort wird er leer und rot statt falsch vorbelegt`, w.area === '' && (await rotIntern(p)) === 'area' && w.reporter === 'Erika Muster', JSON.stringify(w));
  await tippe(p, '#reporter-email', 'b');
  check(`${rolle}: E-Mail-Vorschlag ab dem ersten Buchstaben`, gleich(await vorschlaege(p), ['bernd@example.org']), String(await vorschlaege(p)));
  await p.keyboard.press('Backspace'); await warte(100);
  await klick(p, 'übernehmen');
  check(`${rolle}: passende Adresse mit einem Tipp übernommen`, (await modal(p))['reporter-email'] === 'e.muster@example.org');
  if (rolle === 'Admin') {
    await p.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark')); await warte(300);
    await bild(p, 'Intern-dunkel');
  }
  check(`${rolle}: keine Skriptfehler`, p.fehler.length === 0, p.fehler.join('|'));
  await p.browserContext().close();
}
await browser.close();

// aufräumen
await writeDoc('app_data/portal-public', oeffentlich, null);
for (const pfad of [...angelegt.flatMap((id) => [`tickets/${id}`, `mail_server/ticket-${id}`]), tag]) await fetch(`${FS_BASE}/${pfad}`, { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
kiServer.close(); brevo.close();
console.log(fehler ? `\n${fehler} Prüfung(en) fehlgeschlagen.` : '\nAlle Prüfungen bestanden.');
process.exit(fehler ? 1 : 0);
