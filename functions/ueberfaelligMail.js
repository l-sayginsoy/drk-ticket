// Handlungsaufforderung an Bearbeiter mit überfälligen Aufträgen: an Arbeitstagen morgens, höchstens EINE Mail pro Person und Tag.
// Geht nur ans Team, nie an Melder (siehe CLAUDE.md, Regel zum E-Mail-Versand).
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { drkEmailShellHtml, escapeHtml, DRK_TICKET_PORTAL_URL } = require('./portalMail');
const L = require('./ticketLogik');

const baueMail = (name, liste) => {
  const n = liste.length;
  const kopf = n === 1
    ? 'Handlungsbedarf: Du hast 1 überfälligen Auftrag. Bitte kümmere dich heute darum.'
    : `Handlungsbedarf: Du hast ${n} überfällige Aufträge. Bitte kümmere dich heute darum.`;
  const schritte = 'Erledigt? Dann bitte abschließen. Noch nicht möglich? Dann bitte einen neuen Termin setzen oder den Auftrag mit Begründung zurückstellen.';
  const seit = (tage) => (tage === 1 ? 'seit 1 Tag' : `seit ${tage} Tagen`);
  const td = 'padding:8px;border-bottom:1px solid #e5e5e5;font-size:14px;color:#222;text-align:left;vertical-align:top;';
  const html = `
<p style="margin:0 0 12px;font-size:15px;color:#333;">Hallo ${escapeHtml(name.split(' ')[0])}</p>
<p style="margin:0 0 16px;font-size:18px;line-height:1.4;font-weight:bold;color:#9d0a0e;">${kopf}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;">
${liste.map(({ t, tage }) => `<tr><td style="${td}"><a href="${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(t.id)}" style="color:#222;font-weight:bold;">${escapeHtml(t.title || '')}</a><br><span style="color:#666;font-size:13px;">Ticket ${escapeHtml(t.id)} &middot; ${escapeHtml([t.area, t.location].filter(Boolean).join(' · '))}</span></td><td style="${td}color:#9d0a0e;font-weight:bold;white-space:nowrap;">${seit(tage)}</td></tr>`).join('\n')}
</table>
<p style="margin:18px 0 0;font-size:15px;line-height:1.55;color:#333;">${schritte}</p>`;
  return {
    subject: n === 1 ? 'Handlungsbedarf: 1 überfälliger Auftrag' : `Handlungsbedarf: ${n} überfällige Aufträge`,
    htmlContent: drkEmailShellHtml('Überfällige Aufträge', html),
    textContent: [`Hallo ${name.split(' ')[0]}`, '', kopf, '',
      ...liste.map(({ t, tage }) => `• Ticket ${t.id}: ${t.title} (${t.area}) überfällig ${seit(tage)}`), '', schritte, '', DRK_TICKET_PORTAL_URL].join('\n'),
  };
};

/** Verschickt die Mails eines Tages. `send` ist sendViaBrevo. */
const sendeUeberfaelligMails = async (db, send, heute = L.jetzt()) => {
  if (!L.istArbeitstag(heute.iso)) return 'Kein Arbeitstag';
  const [users, tickets] = await Promise.all([db.doc('app_data/facility-management-users').get(), db.collection('tickets').get()]);
  const alle = tickets.docs.map((d) => ({ ...d.data(), id: d.id }));
  let gesendet = 0;
  for (const u of users.data()?.value || []) {
    if (!u.isActive || u.availability?.status === 'Abwesend') continue;
    const liste = alle.filter((t) => t.technician === u.name).map((t) => ({ t, tage: L.tageUeberfaellig(t, heute.iso) })).filter((x) => x.tage > 0).sort((a, b) => b.tage - a.tage);
    const adressen = String(u.email || '').split(',').map((a) => a.trim()).filter(Boolean);
    if (!liste.length) continue;
    if (!adressen.length) { console.warn(`${liste.length} überfällige Aufträge, aber keine Mailadresse bei Benutzer ${u.id}`); continue; }
    // Merker zuerst: Der Zeitplaner darf doppelt auslösen, die Mail nicht.
    const merker = db.doc(`mail_server/ueberfaellig-${heute.iso}-${u.id}`);
    try { await merker.create({ at: new Date().toISOString(), anzahl: liste.length }); } catch (err) { if (err.code === 6) continue; throw err; }
    for (const to of adressen) {
      try { await send({ to, ...baueMail(u.name, liste) }); gesendet++; } catch (err) { console.error(`Überfällig-Mail an Benutzer ${u.id} fehlgeschlagen: ${err.message}`); }
    }
  }
  console.info(`Überfällig-Mails gesendet: ${gesendet}`);
  return gesendet;
};

exports.baueMail = baueMail;
exports.sendeUeberfaelligMails = sendeUeberfaelligMails;
exports.ueberfaelligErinnerung = (db, send) => onSchedule(
  { region: 'europe-west3', schedule: '0 7 * * 1-5', timeZone: L.TZ, retryCount: 0 },
  async () => { await sendeUeberfaelligMails(db(), send); },
);
