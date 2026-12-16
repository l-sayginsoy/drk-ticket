// Claude-Connector: Tickets und Veranstaltungen per Sprache aus Claude anlegen (Handy, Web, Desktop, Claude Code).
// Remote-MCP-Server. Zwei Zugänge: Anmeldung mit dem Haustechnik-Konto (claudeAnmeldung.js, Adresse …web.app/claude) oder
// für Claude Code auf dem Mac der persönliche Schlüssel im Kopfzeilenfeld `Authorization: Bearer …`;
// auf dem Server liegt davon nur der SHA-256-Wert (CLAUDE_KEY_HASH in functions/.env, siehe scripts/claude-schluessel.mjs).
// Bewusst klein: lesen und NEU anlegen. Nichts hier kann Tickets ändern, abschließen oder löschen.
const { createHash, timingSafeEqual, randomInt } = require('crypto');
const { onRequest } = require('firebase-functions/v2/https');
const { initializeApp, getApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const L = require('./ticketLogik');

const DB_ID = 'ai-studio-e01f0d33-f3e7-4c71-8027-b8f472b6f9ef';
const PORTAL = 'https://drk-facility-dashboard.web.app';
const SCHLUESSEL_PERSON = 'Levent';
let adminApp;
try { adminApp = getApp(); } catch { adminApp = initializeApp(); }
const db = () => getFirestore(adminApp, DB_ID);
const anmeldung = require('./claudeAnmeldung')(db, () => getAuth(adminApp));

/** Fehler, den Claude dem Nutzer erklären soll (es wurde nichts gespeichert). */
class Hinweis extends Error {}

const bearer = (req) => String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
const schluesselOk = (ist) => {
  const soll = Buffer.from(process.env.CLAUDE_KEY_HASH || '', 'hex');
  if (soll.length !== 32 || !ist) return false;
  return timingSafeEqual(soll, createHash('sha256').update(ist).digest());
};

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

const ladeStammdaten = async (tx) => {
  const refs = ['users', 'settings', 'locations'].map((k) => db().doc(`app_data/facility-management-${k}`));
  const [u, s, l] = await (tx ? tx.getAll(...refs) : db().getAll(...refs));
  return {
    users: (u.data()?.value || []).filter((x) => x.isActive),
    settings: s.data()?.value || {},
    orte: (l.data()?.value || []).filter((x) => x.isActive).map((x) => x.name),
  };
};

/** Name aus der Liste finden: genau, sonst eindeutiger Teil („Heiko" → „Heiko Saupert"). */
const finde = (eingabe, namen, was) => {
  const ziel = norm(eingabe);
  const genau = namen.filter((n) => norm(n) === ziel);
  const teil = namen.filter((n) => norm(n).split(' ').includes(ziel));
  const treffer = genau.length ? genau : teil;
  if (treffer.length === 1) return treffer[0];
  throw new Hinweis(`${was} „${eingabe}" ist ${treffer.length ? 'nicht eindeutig' : 'nicht bekannt'}. Möglich sind: ${namen.join(', ')}. Es wurde nichts angelegt.`);
};

// Zimmer 101 bis 4xx: die erste Ziffer ist der Wohnbereich (an 400 abgeschlossenen Tickets geprüft, 16.12.2026).
const WOHNBEREICH = { 1: 'Schlosspark', 2: 'Ebertpark', 3: 'Rheinufer', 4: 'An den Seen' };
const bereichAusZimmer = (ort, titel, orte) => {
  const treffer = [...ort.matchAll(/(?<!\d)([1-4])\d{2}(?!\d)/g), ...titel.matchAll(/(?:zimmer|zi\.?|raum)\s*([1-4])\d{2}(?!\d)/gi)];
  const bereiche = new Set(treffer.map((m) => WOHNBEREICH[m[1]]));
  const [b] = bereiche;
  return bereiche.size === 1 && orte.includes(b) ? b : null;
};

/** Freie Ticketnummern über alle drei Sammlungen und die Löschliste (wie persistTicket im Browser). */
const freieNummern = async (tx, anzahl) => {
  const geloescht = new Set((await tx.get(db().doc('app_data/deleted-ticket-ids'))).data()?.value || []);
  const frei = [];
  for (let runde = 0; runde < 10 && frei.length < anzahl; runde++) {
    const kandidaten = new Set();
    while (kandidaten.size < anzahl - frei.length) {
      const id = String(randomInt(30000, 40000));
      if (!geloescht.has(id) && !frei.includes(id)) kandidaten.add(id);
    }
    const ids = [...kandidaten];
    const snaps = await tx.getAll(...ids.flatMap((id) => ['tickets', 'routine_tickets', 'completed_tickets'].map((c) => db().doc(`${c}/${id}`))));
    ids.forEach((id, i) => { if (!snaps.slice(i * 3, i * 3 + 3).some((s) => s.exists)) frei.push(id); });
  }
  if (frei.length < anzahl) throw new Hinweis('Keine freien Ticketnummern gefunden. Es wurde nichts angelegt.');
  return frei;
};

/** Gemeinsame Felder; ist die Person abwesend, wird das Ticket geparkt wie beim Anlegen in der App. */
const baueTicket = (felder, heute, users) => {
  const person = users.find((u) => u.name === felder.technician);
  const abwesend = person?.availability?.status === 'Abwesend';
  return {
    notes: [], photos: [], hasNewNoteFromReporter: false, is_emergency: false, isNew: true, autoAssigned: false,
    entryDate: heute.de, entryTime: heute.zeit, status: 'Offen', ...felder,
    ...(abwesend ? {
      status: 'Zurückgestellt', parkedForReturnOf: person.name, parkedAt: heute.iso,
      notes: [`GEPARKT: an abwesenden ${person.name} zugewiesen – wartet auf Rückkehr.`],
    } : {}),
  };
};

/**
 * Anlegen nacheinander statt gleichzeitig: Alle Anlagen lesen und schreiben dasselbe Sperrdokument. Sendet Claude dieselbe
 * Anfrage doppelt, sieht die zweite dadurch die Tickets der ersten. Listenabfragen laufen bewusst außerhalb der Transaktion
 * (nach dem Lesen der Sperre), die Datenbank-Edition erlaubt sie darin nicht.
 */
const nacheinander = (fn) => db().runTransaction(async (tx) => {
  const sperre = db().doc('mail_server/claude-anlage');
  await tx.get(sperre);
  const ergebnis = await fn(tx);
  tx.set(sperre, { at: new Date().toISOString() });
  return ergebnis;
});

const zeile = (t) => {
  const wer = t.technician === 'N/A' ? '⚠ noch ohne Bearbeiter' : t.technician;
  return `Ticket ${t.id}: ${t.title} | ${[t.area, t.location].filter(Boolean).join(', ')} | ${wer} | ${t.priority} | fällig ${t.dueDate}`
    + `${t.parkedForReturnOf ? ' | Person ist abwesend, Ticket wartet auf Rückkehr' : ''} | ${PORTAL}/?ticket=${t.id}`;
};

const pruefeDatum = (iso, was, heuteIso) => {
  if (!L.isEchtesDatum(iso)) throw new Hinweis(`${was}: „${iso}" ist kein gültiges Datum (JJJJ-MM-TT). Es wurde nichts angelegt.`);
  if (iso < heuteIso) throw new Hinweis(`${was}: ${L.isoToDe(iso)} liegt in der Vergangenheit. Es wurde nichts angelegt.`);
  return iso;
};

const ticketsAnlegen = (eingaben, melder) => nacheinander(async (tx) => {
  const heute = L.jetzt();
  const { users, settings, orte } = await ladeStammdaten(tx);
  const offene = (await db().collection('tickets').get()).docs.map((d) => d.data());
  const geplant = [...offene];
  const neu = [], vorhanden = [];

  for (const e of eingaben) {
    const ort = (e.ort || '').trim();
    const bereich = e.bereich ? finde(e.bereich, orte, 'Bereich') : bereichAusZimmer(ort, e.titel, orte);
    if (!bereich) throw new Hinweis(`Für „${e.titel}" fehlt der Bereich. Möglich sind: ${orte.join(', ')}. Es wurde nichts angelegt.`);
    // Schutz vor Doppelten, z. B. wenn Claude nach einem Verbindungsabbruch noch einmal sendet
    const doppelt = offene.find((t) => t.entryDate === heute.de && norm(t.title) === norm(e.titel) && norm(t.area) === norm(bereich) && norm(t.location) === norm(ort));
    if (doppelt) { vorhanden.push(doppelt); continue; }

    const beschreibung = (e.beschreibung || '').trim();
    const text = `${e.titel} ${beschreibung}`;
    const categoryId = L.inferCategoryFromText(text, settings.routingRules || []);
    const gewuenscht = e.bearbeiter ? finde(e.bearbeiter, users.map((u) => u.name), 'Bearbeiter') : null;
    const technician = gewuenscht || L.assignTicket({ title: e.titel, description: beschreibung }, users, geplant, settings.routingRules || [], settings.learnedRouting);
    const t = baueTicket({
      ticketType: 'reactive', origin: 'manual', reporter: melder, title: e.titel.trim(), description: beschreibung, area: bereich, location: ort, categoryId, technician,
      autoAssigned: !gewuenscht && technician !== 'N/A',
      priority: e.prioritaet || L.bestimmePrioritaet(text, categoryId, settings),
      dueDate: L.isoToDe(e.faellig_am ? pruefeDatum(e.faellig_am, e.titel, heute.iso) : L.plusWerktage(heute.iso, 2)),
    }, heute, users);
    neu.push(t);
    geplant.push(t);
  }

  if (neu.length) {
    const ids = await freieNummern(tx, neu.length);
    neu.forEach((t, i) => { t.id = ids[i]; tx.create(db().doc(`tickets/${t.id}`), t); });
  }
  return [
    neu.length ? `${neu.length} Ticket(s) angelegt:\n${neu.map(zeile).join('\n')}` : 'Kein neues Ticket angelegt.',
    vorhanden.length ? `Heute schon vorhanden und nicht doppelt angelegt:\n${vorhanden.map(zeile).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
});

const veranstaltungAnlegen = (e) => nacheinander(async (tx) => {
  const heute = L.jetzt();
  pruefeDatum(e.datum, 'Veranstaltung', heute.iso);
  const { users } = await ladeStammdaten(tx);
  const amTag = (await db().collection('events').where('date', '==', e.datum).get()).docs.map((d) => d.data());
  if (amTag.some((x) => !x.archivedAt && norm(x.title) === norm(e.titel))) {
    throw new Hinweis(`„${e.titel}" am ${L.isoToDe(e.datum)} gibt es schon. Es wurde nichts angelegt. Änderungen bitte in der App unter Veranstaltungen.`);
  }
  const eventId = `ev-${Date.now()}-${randomInt(1000)}`;
  const titel = e.titel.trim(), ort = (e.ort || '').trim();

  const tickets = [];
  const tasks = e.aufgaben.map((a, i) => {
    const assignee = finde(a.zustaendig, users.map((u) => u.name), 'Zuständige Person');
    const dueIso = a.faellig_am ? pruefeDatum(a.faellig_am, a.aufgabe || titel, heute.iso) : e.datum;
    const items = (a.checkliste || []).map((label, n) => ({ id: `ei-${Date.now()}-${i}-${n}`, label }));
    const task = { id: `et-${Date.now()}-${i}`, label: (a.aufgabe || '').trim() || assignee, assignee, description: (a.beschreibung || '').trim(), dueDate: dueIso, items };
    tickets.push(baueTicket({
      ticketType: 'preventive', origin: 'event', eventId, eventTaskId: task.id, reporter: 'System',
      title: task.label !== assignee ? `[${titel}] ${task.label}` : `[${titel}]`,
      description: task.description, area: ort || 'Veranstaltung', location: ort, technician: assignee, categoryId: '',
      priority: a.prioritaet || 'Mittel', dueDate: L.isoToDe(dueIso),
      ...(items.length ? { eventChecklistItems: items, eventChecklistDone: [] } : {}),
    }, heute, users));
    return task;
  });

  const ids = await freieNummern(tx, tickets.length);
  tickets.forEach((t, i) => { t.id = ids[i]; tasks[i].ticketId = ids[i]; tx.create(db().doc(`tickets/${t.id}`), t); });
  tx.create(db().doc(`events/${eventId}`), {
    id: eventId, title: titel, date: e.datum, time: e.von || '', timeTo: e.bis || '', location: ort,
    description: (e.beschreibung || '').trim(), tasks, createdAt: new Date().toISOString(),
  });
  return `Veranstaltung „${titel}" am ${L.isoToDe(e.datum)}${e.von ? ` um ${e.von} Uhr` : ''} angelegt, ${tickets.length} Ticket(s):\n${tickets.map(zeile).join('\n')}`;
});

const ueberfaelligeAnzeigen = async () => {
  const heute = L.jetzt();
  const alle = (await db().collection('tickets').get()).docs.map((d) => d.data())
    .map((t) => ({ t, tage: L.tageUeberfaellig(t, heute.iso) })).filter((x) => x.tage > 0).sort((a, b) => b.tage - a.tage);
  if (!alle.length) return 'Es gibt keine überfälligen Tickets.';
  const gruppen = new Map();
  for (const x of alle) gruppen.set(x.t.technician, [...(gruppen.get(x.t.technician) || []), x]);
  return `${alle.length} überfällige Ticket(s):\n\n` + [...gruppen].map(([name, liste]) =>
    `${name === 'N/A' ? 'Ohne Bearbeiter' : name} (${liste.length}):\n${liste.map(({ t, tage }) => `${zeile(t)} | seit ${tage} Tag(en) überfällig`).join('\n')}`).join('\n\n');
};

const stammdatenLesen = async () => {
  const { users, settings, orte } = await ladeStammdaten();
  const h = L.jetzt();
  return [
    `Heute: ${h.wochentag}, ${h.de} (${h.iso})`,
    `Bereiche: ${orte.join(', ')}`,
    `Personen: ${users.map((u) => `${u.name} (${u.role}${u.availability?.status === 'Abwesend' ? ', ABWESEND' : ''})`).join(', ')}`,
    `Kategorien (werden automatisch erkannt): ${(settings.ticketCategories || []).map((c) => c.name).join(', ')}`,
  ].join('\n');
};

const ANLEITUNG = `Haustechnik-Tickets des DRK-Hauses. Der Nutzer ist Administrator und spricht oft im Gehen, diktierte Texte enthalten Hörfehler. Antworte kurz auf Deutsch.

Meldungen: Zerlege das Gesagte in einzelne Arbeiten und lege ALLE mit EINEM Aufruf von tickets_anlegen an, ein Ticket je Arbeit. Nicht vorher nachfragen, wenn Ort und Arbeit klar sind. Beispiel „Kommode im Flur muss weg, Fenster sind dreckig, in der Küche müssen die Leisten erneuert werden" sind drei Tickets. Gilt ein Ort für mehrere Punkte, übernimm ihn für alle.
Bereich: Zimmer 1xx ist Schlosspark, 2xx Ebertpark, 3xx Rheinufer, 4xx An den Seen, das erkennt der Server selbst. Ist der Bereich sonst unklar (z. B. nur „Flur"), frage EINMAL kurz nach und verwende die Antwort für alle betroffenen Punkte.
Bearbeiter, Priorität und Termin nur angeben, wenn der Nutzer sie nennt, sonst entscheiden die Regeln der App. „Dringend", „sofort" oder eine Gefahr (Wasser, Strom, Sturz, Brand) ist Priorität Hoch.
Veranstaltungen: veranstaltung_anlegen mit einer Aufgabe je zuständiger Person. Fehlt Datum oder Person, frage nach.
Keine Namen oder Gesundheitsdaten von Bewohnern in Tickets schreiben, die Zimmernummer genügt.
Nenne danach je Ticket Nummer, Arbeit und Bearbeiter. Weise deutlich auf Tickets ohne Bearbeiter hin.`;

const datum = z.string().describe('JJJJ-MM-TT');
const uhrzeit = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe('HH:MM');
const prio = z.enum(['Hoch', 'Mittel', 'Niedrig']);

const baueServer = (melder) => {
  const server = new McpServer({ name: 'haustechnik-tickets', title: 'DRK Haustechnik Tickets', version: '1.0.0' }, { instructions: ANLEITUNG });
  const tool = (name, config, fn) => server.registerTool(name, config, async (args) => {
    try {
      return { content: [{ type: 'text', text: await fn(args) }] };
    } catch (err) {
      if (!(err instanceof Hinweis)) console.error(`${name}:`, err);
      return { isError: true, content: [{ type: 'text', text: err instanceof Hinweis ? err.message : 'Technischer Fehler, es wurde nichts angelegt. Bitte noch einmal versuchen.' }] };
    }
  });
  const lesen = { readOnlyHint: true, openWorldHint: false };
  const anlegen = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  tool('stammdaten_lesen', {
    title: 'Bereiche und Personen lesen', annotations: lesen, inputSchema: {},
    description: 'Heutiges Datum, gültige Bereiche und Personen samt Abwesenheit. Vor Veranstaltungen oder bei unklarem Namen, Bereich oder Datum aufrufen.',
  }, stammdatenLesen);

  tool('tickets_anlegen', {
    title: 'Tickets anlegen', annotations: anlegen,
    description: 'Legt ein oder mehrere Haustechnik-Tickets an (ein Eintrag je Arbeit, alle in einem Aufruf). Alles oder nichts: bei einem Fehler wird keines gespeichert.',
    inputSchema: {
      tickets: z.array(z.object({
        titel: z.string().trim().min(3).max(120).describe('Kurz und sachlich, z. B. „Lampe defekt"'),
        ort: z.string().max(120).optional().describe('Genaue Stelle, z. B. „Zimmer 102" oder „Flur"'),
        bereich: z.string().optional().describe('Name aus stammdaten_lesen. Weglassen, wenn eine Zimmernummer genannt ist.'),
        beschreibung: z.string().max(2000).optional().describe('Nur zusätzliche Einzelheiten, die der Nutzer genannt hat'),
        prioritaet: prio.optional(),
        bearbeiter: z.string().optional().describe('Nur wenn der Nutzer eine Person nennt'),
        faellig_am: datum.optional().describe('JJJJ-MM-TT, nur wenn der Nutzer einen Termin nennt'),
      })).min(1).max(30),
    },
  }, ({ tickets }) => ticketsAnlegen(tickets, melder));

  tool('veranstaltung_anlegen', {
    title: 'Veranstaltung anlegen', annotations: anlegen,
    description: 'Legt eine Veranstaltung an und für jede Aufgabe ein Ticket bei der zuständigen Person.',
    inputSchema: {
      titel: z.string().trim().min(3).max(120), datum, von: uhrzeit.optional(), bis: uhrzeit.optional(),
      ort: z.string().max(120).optional().describe('Raum, z. B. „Kleiner Saal"'),
      beschreibung: z.string().max(2000).optional(),
      aufgaben: z.array(z.object({
        zustaendig: z.string().describe('Name der Person'),
        aufgabe: z.string().max(120).optional().describe('z. B. „Stühle stellen"'),
        beschreibung: z.string().max(2000).optional(),
        faellig_am: datum.optional().describe('JJJJ-MM-TT, ohne Angabe gilt der Tag der Veranstaltung'),
        prioritaet: prio.optional(),
        checkliste: z.array(z.string().min(1).max(200)).max(30).optional().describe('Einzelne Punkte zum Abhaken'),
      })).min(1).max(20),
    },
  }, veranstaltungAnlegen);

  tool('ueberfaellige_anzeigen', {
    title: 'Überfällige Tickets anzeigen', annotations: lesen, inputSchema: {},
    description: 'Alle überfälligen Tickets, gruppiert nach Bearbeiter, älteste zuerst.',
  }, ueberfaelligeAnzeigen);
  return server;
};

exports.claudeConnector = onRequest({ region: 'europe-west3', invoker: 'public', maxInstances: 3 }, async (req, res) => {
  if (await anmeldung.route(req, res)) return;
  res.set('Cache-Control', 'no-store');
  const token = bearer(req);
  const melder = schluesselOk(token) ? SCHLUESSEL_PERSON : await anmeldung.person(token);
  if (!melder) { res.set('WWW-Authenticate', anmeldung.WWW_AUTHENTICATE).status(401).json({ error: 'unauthorized' }); return; }
  if (req.method !== 'POST') { res.set('Allow', 'POST').status(405).json({ error: 'method_not_allowed' }); return; }
  // Zustandslos: jede Anfrage bekommt einen frischen Server, passend zu Cloud Functions
  const server = baueServer(melder);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
