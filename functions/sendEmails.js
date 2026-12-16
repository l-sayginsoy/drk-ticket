const { createHash } = require('crypto');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp, getApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { buildConfirmationMail } = require('./portalMail');

const SENDER_EMAIL = 'drk.vorderpfalz.serviceportal@gmail.com';
const SENDER_NAME  = 'DRK Serviceportal';

// Im lokalen Emulator NIE echte Mails: dort geht alles an die Attrappe aus scripts/test-mail.mjs.
const BREVO_URL = process.env.FUNCTIONS_EMULATOR === 'true' ? 'http://127.0.0.1:5999' : 'https://api.brevo.com';

// Benannte Datenbank der App (wie in userAdmin.js)
const DB_ID = 'ai-studio-e01f0d33-f3e7-4c71-8027-b8f472b6f9ef';
let adminApp;
try { adminApp = getApp(); } catch { adminApp = initializeApp(); }
const db = () => getFirestore(adminApp, DB_ID);

const ROLES = ['admin', 'techniker', 'hauswirtschaft'];
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

// Grenzen für Bestätigungen ohne Anmeldung (schützt vor Skripten, die massenhaft Meldungen anlegen)
const CONFIRM_MAX_AGE_MS = 15 * 60 * 1000;
const CONFIRM_MAX_PER_DAY = 100;
const CONFIRM_MAX_PER_RECIPIENT = 10;

/** Angemeldet UND aktives Rollenprofil users/{uid} – gleiche Bedingung wie isStaff() in firestore.rules. */
const isStaff = async (request) => {
  if (!request.auth) return false;
  const me = await db().doc(`users/${request.auth.uid}`).get();
  return me.exists && me.data().active !== false && ROLES.includes(me.data().role);
};

const sendViaBrevo = async ({ to, subject, htmlContent, textContent }) => {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new HttpsError('internal', 'BREVO_API_KEY nicht konfiguriert.');

  let res;
  try {
    res = await fetch(`${BREVO_URL}/v3/smtp/email`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
      body: JSON.stringify({
        sender: { email: SENDER_EMAIL, name: SENDER_NAME },
        to:     [{ email: to }],
        subject, htmlContent, textContent,
      }),
    });
  } catch (err) {
    throw new HttpsError('unavailable', `Netzwerkfehler: ${String(err)}`);
  }

  const rawText = await res.text();
  if (!res.ok) {
    let detail = rawText.slice(0, 400);
    try {
      const j = JSON.parse(rawText);
      if (j?.message) detail = j.message;
    } catch { /* ignore */ }
    console.error(`Brevo Fehler ${res.status}: ${detail}`);
    throw new HttpsError('internal', `Brevo HTTP ${res.status}: ${detail}`);
  }

  let messageId = '';
  try { messageId = JSON.parse(rawText)?.messageId || ''; } catch { /* ignore */ }
  console.info(`Brevo OK | messageId: ${messageId}`);
  return { ok: true, messageId };
};

/**
 * Melder-Portal (ohne Anmeldung): Eingangsbestätigung zu EINEM gerade angelegten Ticket.
 * Empfänger und Inhalt kommen aus dem gespeicherten Ticket, nie aus dem Aufruf. Pro Ticket genau eine Mail.
 * Merker und Tageszähler liegen in `mail_server/` (für Browser gesperrt, siehe firestore.rules).
 */
const sendPortalConfirmation = async (ticketId) => {
  const notAllowed = () => new HttpsError('permission-denied', 'E-Mail-Versand ist nur nach Anmeldung möglich.');
  if (!/^\d{5}$/.test(ticketId)) throw notAllowed();

  const ticketRef = db().doc(`tickets/${ticketId}`);
  const sentRef = db().doc(`mail_server/ticket-${ticketId}`);
  const dayRef = db().doc(`mail_server/tag-${new Date().toISOString().slice(0, 10)}`);

  const mail = await db().runTransaction(async (tx) => {
    const [ticket, sent, day] = await Promise.all([tx.get(ticketRef), tx.get(sentRef), tx.get(dayRef)]);
    if (!ticket.exists || Date.now() - ticket.createTime.toMillis() > CONFIRM_MAX_AGE_MS) throw notAllowed();
    if (sent.exists) throw new HttpsError('already-exists', 'Für dieses Ticket wurde bereits eine Bestätigung versendet.');
    const to = String(ticket.data().reporter_email || '').trim();
    if (!EMAIL_RE.test(to)) throw new HttpsError('failed-precondition', 'Am Ticket ist keine gültige E-Mail-Adresse hinterlegt.');

    const key = createHash('sha256').update(to.toLowerCase()).digest('hex').slice(0, 24); // keine Adresse im Klartext ablegen
    const { total = 0, recipients = {} } = day.data() || {};
    if (total >= CONFIRM_MAX_PER_DAY || (recipients[key] || 0) >= CONFIRM_MAX_PER_RECIPIENT) {
      console.warn(`Tagesgrenze für Bestätigungen erreicht (gesamt ${total}).`);
      throw new HttpsError('resource-exhausted', 'Heute wurden bereits sehr viele Bestätigungen versendet. Ihre Meldung ist trotzdem gespeichert.');
    }
    tx.set(sentRef, { at: new Date().toISOString() });
    tx.set(dayRef, { total: total + 1, recipients: { ...recipients, [key]: (recipients[key] || 0) + 1 } });
    return { to, ...buildConfirmationMail(ticketId, String(ticket.data().title || '').slice(0, 200)) };
  });

  try {
    return await sendViaBrevo(mail);
  } catch (err) {
    await sentRef.delete().catch(() => {}); // nicht versendet → erneuter Versuch bleibt möglich
    throw err;
  }
};

/**
 * Sendet eine Transaktions-E-Mail über die Brevo REST-API.
 * Der API-Key bleibt serverseitig in process.env.BREVO_API_KEY (functions/.env).
 *
 *   Mitarbeitende (angemeldet):  { to, subject, htmlContent, textContent }
 *   Melder (nicht angemeldet):   { kind: 'ticket_created', ticketId }  → siehe sendPortalConfirmation
 */
exports.sendBrevoMail = onCall(
  { region: 'europe-west3', cors: true },
  async (request) => {
    const { to, subject, htmlContent, textContent, kind, ticketId } = request.data || {};

    if (kind === 'ticket_created') return sendPortalConfirmation(String(ticketId || ''));

    if (!(await isStaff(request))) {
      // Übergang: noch nicht neu geladene Portal-Seiten schicken die alte Form. Nur die Ticketnummer aus dem Betreff
      // wird verwendet, Empfänger und Inhalt werden ignoriert. Kann nach ein paar Wochen entfallen.
      const legacy = /^Ihre Meldung wurde erfasst – Ticket (\d{5})$/.exec(String(subject || ''));
      return sendPortalConfirmation(legacy ? legacy[1] : '');
    }

    if (!to || !subject) {
      throw new HttpsError('invalid-argument', 'to und subject sind Pflichtfelder.');
    }
    return sendViaBrevo({
      to: String(to), subject: String(subject),
      htmlContent: String(htmlContent || ''), textContent: String(textContent || ''),
    });
  }
);

/**
 * Prüft, ob der Brevo-API-Key gültig ist (kein Mailversand).
 * Wird vom Admin-Dashboard alle 30 Min aufgerufen. Nur für Angemeldete.
 */
exports.checkBrevoHealth = onCall(
  { region: 'europe-west3', cors: true },
  async (request) => {
    if (!(await isStaff(request))) throw new HttpsError('permission-denied', 'Bitte anmelden.');
    const apiKey = process.env.BREVO_API_KEY;
    if (!apiKey) {
      return { ok: false, status: 0, message: 'BREVO_API_KEY nicht konfiguriert.' };
    }
    try {
      const res = await fetch(`${BREVO_URL}/v3/account`, {
        method:  'GET',
        headers: { 'api-key': apiKey, Accept: 'application/json' },
      });
      const text = await res.text();
      if (res.ok) return { ok: true, status: res.status, message: '' };
      let msg = text.slice(0, 400);
      try { const j = JSON.parse(text); if (j?.message) msg = j.message; } catch { /* ignore */ }
      return { ok: false, status: res.status, message: msg };
    } catch (err) {
      return { ok: false, status: 0, message: String(err) };
    }
  }
);

// Benutzerverwaltung (Firebase-Anmeldung, nur für Admins)
exports.adminManageUser = require('./userAdmin').adminManageUser;

// Tickets per Sprache aus Claude anlegen
exports.claudeConnector = require('./claudeConnector').claudeConnector;

// Morgens an Arbeitstagen: eine Mail pro Person mit ihren überfälligen Aufträgen
exports.ueberfaelligErinnerung = require('./ueberfaelligMail').ueberfaelligErinnerung(db, sendViaBrevo);

// KI-Sprechfeld im Melder-Portal: gesprochener Satz → Vorschläge fürs Formular
exports.portalSpracheAuswerten = require('./portalSprache').portalSpracheAuswerten(db);
