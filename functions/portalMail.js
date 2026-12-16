// Eingangsbestätigung an Melder („Meldung erfasst"). Wird auf dem Server gebaut, damit niemand ohne Anmeldung
// Empfänger oder Inhalt einer Mail bestimmen kann. Aussehen identisch mit `ticket_created` in App.tsx –
// bei Änderungen an der Vorlage bitte beide Stellen anpassen (scripts/test-mail.mjs vergleicht sie).
const DRK_TICKET_PORTAL_URL = 'https://drk-facility-dashboard.web.app';
const DRK_RED = '#9d0a0e';
const DRK_PAGE_BG = '#ffffff';
const DRK_LOGO_EMAIL_SRC = `${DRK_TICKET_PORTAL_URL}/drk-logo-wide.png`;

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const portalDeepLink = (ticketId) => `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(ticketId)}`;

const portalOpenButtonRowHtml = (ticketId) => {
  const href = portalDeepLink(ticketId);
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td bgcolor="${DRK_RED}" style="background:${DRK_RED};border-radius:6px;padding:14px 32px;">
<a href="${href}" style="display:block;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;white-space:nowrap;mso-line-height-rule:exactly;line-height:1.2;">Ticket im Portal &#246;ffnen</a>
</td></tr></table>`;
};

const drkEmailShellHtml = (bannerTitle, innerBodyHtml) => `<!DOCTYPE html>
<html lang="de" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(bannerTitle)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch><o:AllowPNG/></o:OfficeDocumentSettings></xml><![endif]-->
</head>
<body style="margin:0;padding:0;background:${DRK_PAGE_BG};">

<!--[if mso]>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${DRK_PAGE_BG}">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="width:600px;border-collapse:collapse;">
<tr><td bgcolor="${DRK_RED}" height="6" style="background:${DRK_RED};height:6px;line-height:6px;font-size:1px;mso-line-height-rule:exactly;">&nbsp;</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;padding:16px 22px;">
<img src="${DRK_LOGO_EMAIL_SRC}" alt="DRK Logo" width="240" style="display:block;border:0;width:240px;">
</td></tr>
<tr><td bgcolor="${DRK_RED}" style="background:${DRK_RED};padding:20px 22px 24px;">
<p style="margin:0;font-size:24px;font-weight:bold;color:#ffffff;line-height:1.3;font-family:Arial,Helvetica,sans-serif;mso-line-height-rule:exactly;">${escapeHtml(bannerTitle)}</p>
</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;padding:24px 22px;font-family:Arial,Helvetica,sans-serif;">
${innerBodyHtml}
</td></tr>
<tr><td bgcolor="#f5f5f5" style="background:#f5f5f5;padding:16px 22px;border-top:1px solid #e0e0e0;">
<p style="margin:0;font-size:12px;color:#888888;text-align:center;font-family:Arial,Helvetica,sans-serif;">Automatische Nachricht &middot; bitte nicht auf diese E-Mail antworten</p>
<p style="margin:8px 0 0;font-size:13px;font-weight:bold;color:#666666;text-align:center;font-family:Arial,Helvetica,sans-serif;">DRK Serviceportal</p>
</td></tr>
</table>
</td></tr></table>
<![endif]-->

<!--[if !mso]><!--><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${DRK_PAGE_BG}" style="background:${DRK_PAGE_BG};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" align="center" cellspacing="0" cellpadding="0" border="0" width="600" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,.06);">
  <tr><td bgcolor="${DRK_RED}" style="background:${DRK_RED};padding:0;height:6px;line-height:6px;font-size:1px;">&nbsp;</td></tr>
  <tr><td bgcolor="#ffffff" style="background:#ffffff;padding:18px 22px;">
    <img src="${DRK_LOGO_EMAIL_SRC}" alt="DRK Logo" width="300" style="display:block;width:300px;max-width:100%;height:auto;border:0;">
  </td></tr>
  <tr><td bgcolor="${DRK_RED}" style="background:${DRK_RED};padding:22px 22px 26px;">
    <p style="margin:0;font-size:24px;font-weight:bold;color:#ffffff;line-height:1.25;font-family:Arial,Helvetica,sans-serif;">${escapeHtml(bannerTitle)}</p>
  </td></tr>
  <tr><td style="padding:24px 22px 22px;font-family:Arial,Helvetica,sans-serif;">${innerBodyHtml}</td></tr>
</table>
<p style="margin:14px auto 0;font-size:12px;color:#888888;text-align:center;line-height:1.45;font-family:Arial,Helvetica,sans-serif;">Automatische Nachricht &middot; bitte nicht auf diese E-Mail antworten</p>
<p style="margin:8px auto 0;font-size:13px;font-weight:bold;color:#666666;text-align:center;line-height:1.3;font-family:Arial,Helvetica,sans-serif;">DRK Serviceportal</p>
</td></tr></table>
<!--<![endif]-->

</body></html>`;

const confirmationText = (ticketId) => {
  const line = '────────────────────────────';
  return [
    'DRK Serviceportal',
    '',
    `Ticketnummer: ${ticketId}`,
    '',
    'Ihre Meldung ist bei uns eingegangen und befindet sich nun in der Bearbeitung.',
    '',
    line,
    '  TICKETNUMMER',
    line,
    `  ${ticketId}`,
    '',
    'Direktlink (Ticket ist in der Adresse bereits enthalten):',
    `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(ticketId)}`,
    '',
    'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
  ].join('\n');
};

const confirmationHtml = (ticketId, title) => {
  const inner = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#333;"><strong>Ticketnummer: ${escapeHtml(ticketId)}</strong></p>
<p style="margin:0 0 4px;font-size:14px;color:#555;">Betreff</p>
<p style="margin:0 0 16px;font-size:15px;font-weight:600;color:#222;">${escapeHtml(title)}</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:#333;">Ihre Meldung ist bei uns eingegangen und befindet sich nun in der Bearbeitung.</p>
${portalOpenButtonRowHtml(ticketId)}
<p style="margin:18px 0 0;font-size:14px;line-height:1.55;color:#444;font-family:Arial,Helvetica,sans-serif;">Mit diesem Button öffnen Sie das Meldeportal. Ihre Ticketnummer ist im Link bereits enthalten – Sie müssen sie <strong>nicht erneut eingeben</strong>.</p>`;
  return drkEmailShellHtml('Meldung erfasst', inner);
};

exports.buildConfirmationMail = (ticketId, title) => ({
  subject: `Ihre Meldung wurde erfasst – Ticket ${ticketId}`,
  htmlContent: confirmationHtml(ticketId, title),
  textContent: confirmationText(ticketId),
});

// Gleicher Rahmen für die Überfällig-Mail ans Team (ueberfaelligMail.js)
Object.assign(exports, { drkEmailShellHtml, escapeHtml, DRK_TICKET_PORTAL_URL });
