
import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  Ticket, Status, Priority, Role, GroupableKey, User, Location, AppSettings, Asset, MaintenancePlan, AvailabilityStatus, RoutingRule, RoutineSchedule, RoutineDayCompletion, SLARule, DrkEvent, EventTask, ManageUserResult
} from './types';
import { MOCK_TICKETS, MOCK_USERS, MOCK_LOCATIONS, STATUSES, DEFAULT_APP_SETTINGS, MOCK_ASSETS, MOCK_MAINTENANCE_PLANS } from './constants';
import { db, functions, auth } from './firebase';
import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { loginEmailFor, toAuthPassword } from './utils/loginName';
import { buildPortalPublic, type PortalPublic } from './utils/portalPublic';
import { buildPortalTicket } from './utils/portalTicket';
import { collection, doc, setDoc, onSnapshot, getDocs, getDoc, deleteDoc, arrayUnion, query, where, updateDoc, runTransaction, deleteField } from 'firebase/firestore';
import { ROUTINE_COMPLETIONS_DOC_PREFIX, ROUTINE_COMPLETIONS_MIGRATION_DOC, completionKey, flattenCompletionDocs, removeCompletions, writeCompletions } from './utils/routineCompletionStore';
import { httpsCallable } from 'firebase/functions';

import Sidebar from './components/Sidebar';
import AppTopBar from './components/AppTopBar';
import FilterBar from './components/FilterBar';
import KanbanBoard from './components/KanbanBoard';
import NewTicketModal from './components/NewTicketModal';
import Portal from './components/Portal';
import TicketTableView from './components/TicketTableView';
import TicketDetailSidebar from './components/TicketDetailSidebar';
import BulkActionBar from './components/BulkActionBar';
import ErledigtTableView from './components/ErledigtTableView';
import ReportsView from './components/ReportsView';
import TechnicianView from './components/TechnicianView';
import OverdueWarning from './components/OverdueWarning';
import SettingsView from './components/SettingsView';
import RoutineSchedulesView from './components/RoutineSchedulesView';
import RoutineNachweisView from './components/RoutineNachweisView';
import EventsView from './components/EventsView';
import CompleteOrderDialog from './components/CompleteOrderDialog';
import ToastContainer, { type Toast } from './components/ToastContainer';
import DashboardRoutineLinkBar from './components/DashboardRoutineLinkBar';
import ZurückgestelltView from './components/ZurückgestelltView';
import { ROUTINE_COMMENT_SUBTASK, localISODate, parseYmdLocal, isRoutineDueOnCalendarDay, routineDayStatus, getMissedDueDate, getRoutinePool, getRoutineAssigneeDisplayName, rotationOffsetFor, relevantDueDate } from './utils/routineHelpers';
import { getStaffChatState, hasUnreadReporterNote } from './utils/staffChat';
import { fetchRpHolidays } from './utils/rpHolidays';
import {
  BREVO_MAIL_STATUS_EVENT,
  checkBrevoAccountApi,
  emitBrevoMailStatus,
  readStoredBrevoMailError,
  type BrevoMailStatusDetail,
} from './utils/brevoHealth';
import { persistTicket, TicketConflictError } from './utils/ticketPersistence';
import { displayNameShort, normalizePersonName } from './utils/displayNames';
import { isTicketParticipant } from './utils/ticketParticipants';
class ErrorBoundary extends React.Component<{children: React.ReactNode}, {hasError: boolean, error: any}> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: any) {
    return { hasError: true, error };
  }

  componentDidCatch(error: any, errorInfo: any) {
    console.error("Uncaught error:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: '2rem', color: 'red' }}>
          <h1>Something went wrong.</h1>
          <pre>{this.state.error?.toString()}</pre>
        </div>
      );
    }

    return this.props.children;
  }
}

const LOCAL_STORAGE_KEY_TICKETS = 'facility-management-tickets';
const LOCAL_STORAGE_KEY_USERS = 'facility-management-users';
const LOCAL_STORAGE_KEY_LOCATIONS = 'facility-management-locations';
const LOCAL_STORAGE_KEY_ASSETS = 'facility-management-assets';
const LOCAL_STORAGE_KEY_PLANS = 'facility-management-plans';
const LOCAL_STORAGE_KEY_SETTINGS = 'facility-management-settings';
const LOCAL_STORAGE_KEY_DELETED_IDS = 'facility-management-deleted-ticket-ids';
const LOCAL_STORAGE_KEY_COMPLETED_TICKETS = 'facility-management-completed-tickets';
const LOCAL_STORAGE_KEY_ROUTINE_TICKETS = 'facility-management-routine-tickets';
// Einmal-Schalter für die einmaligen Daten-Migrationen (Alt-Format → Sammlungen,
// completed/routine aus tickets/ verschieben, closedAt-Backfill, Ghost-Cleanup).
// Liegt als app_data-Dokument vor. Solange NICHT gesetzt, laufen die Migrationen beim
// Laden – inkl. teurer Voll-Scans der completed_tickets-Sammlung. Sobald gesetzt, werden
// diese Voll-Scans bei jedem Laden ÜBERSPRUNGEN (Firestore-Lesekosten sparen).
// Recovery: dieses app_data-Dokument in Firestore löschen → Migrationen laufen einmalig erneut.
const APP_DATA_KEY_MIGRATIONS_DONE = 'data-migrations-v1';

const DRK_TICKET_PORTAL_URL = 'https://drk-facility-dashboard.web.app';
/** An Portal-Farben angelehnt (Haustechnik Service) */
const DRK_RED = '#9d0a0e';
/** Außenbereich der E-Mail: neutral hell (kein Braunton) */
const DRK_PAGE_BG = '#ffffff';
const DRK_LOGO_EMAIL_SRC = `${DRK_TICKET_PORTAL_URL}/drk-logo-wide.png`;

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

type DrkBrevoMailPayload =
  | { kind: 'ticket_created'; ticketId: string; title: string }
  | { kind: 'staff_note'; ticketId: string; noteText: string }
  | { kind: 'ticket_closed'; ticketId: string; title: string }
  | {
      kind: 'ticket_in_progress';
      ticketId: string;
      title: string;
      area: string;
      location: string;
      priority: string;
      technician: string;
      dueDate: string;
      description: string;
    }
  | {
      kind: 'admin_new_ticket';
      ticketId: string;
      title: string;
      area: string;
      location: string;
      categoryName: string;
      priority: string;
      reporter: string;
      description: string;
      entryDate: string;
      entryTime?: string;
    }
  | {
      kind: 'due_date_changed';
      ticketId: string;
      title: string;
      newDueDate: string;
    }
  | {
      kind: 'custom';
      subject: string;
      bodyHtml: string;
      bodyText: string;
    };

const drkBrevoBannerTitle = (p: DrkBrevoMailPayload) => {
  switch (p.kind) {
    case 'ticket_created':
      return 'Meldung erfasst';
    case 'staff_note':
      return 'Neuigkeit zu Ihrer Meldung';
    case 'ticket_closed':
      return 'Meldung abgeschlossen';
    case 'ticket_in_progress':
      return 'Ihre Meldung wird bearbeitet';
    case 'admin_new_ticket':
      return 'Neue Meldung eingegangen';
    case 'due_date_changed':
      return 'Fälligkeitstermin geändert';
    case 'custom':
      return p.subject;
  }
};

const buildDrkBrevoPlainText = (p: DrkBrevoMailPayload) => {
  const line = '────────────────────────────';
  if (p.kind === 'ticket_created') {
    return [
      'DRK Serviceportal',
      '',
      `Ticketnummer: ${p.ticketId}`,
      '',
      'Ihre Meldung ist bei uns eingegangen und befindet sich nun in der Bearbeitung.',
      '',
      line,
      '  TICKETNUMMER',
      line,
      `  ${p.ticketId}`,
      '',
      'Direktlink (Ticket ist in der Adresse bereits enthalten):',
      `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(p.ticketId)}`,
      '',
      'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
    ].join('\n');
  }
  if (p.kind === 'staff_note') {
    return [
      'DRK Serviceportal',
      '',
      `Ticketnummer: ${p.ticketId}`,
      '',
      'Es gibt eine Neuigkeit zu Ihrer Meldung.',
      '',
      line,
      '  NEUE NOTIZ',
      line,
      `  ${p.noteText}`,
      '',
      'Direktlink zu Ihrem Ticket:',
      `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(p.ticketId)}`,
      '',
      'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
    ].join('\n');
  }
  if (p.kind === 'ticket_in_progress') {
    return [
      'DRK Serviceportal',
      '',
      `Ticketnummer: ${p.ticketId}`,
      '',
      'Ihre Meldung wird jetzt bearbeitet. Hier alle Informationen auf einen Blick:',
      '',
      `  Ticket-Nr.:  ${p.ticketId}`,
      `  Betreff:     ${p.title}`,
      `  Standort:    ${p.area}${p.location ? ` › ${p.location}` : ''}`,
      `  Priorität:   ${p.priority}`,
      `  Bearbeiter:  ${p.technician}`,
      `  Fälligkeit:  ${p.dueDate}`,
      ...(p.description ? ['', `  Beschreibung: ${p.description}`] : []),
      '',
      'Direktlink zu Ihrem Ticket:',
      `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(p.ticketId)}`,
      '',
      'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
    ].join('\n');
  }
  if (p.kind === 'admin_new_ticket') {
    return [
      'DRK Serviceportal · Neue Meldung',
      '',
      `Ticket-Nr.: ${p.ticketId}`,
      `Betreff:    ${p.title}`,
      `Gemeldet:   ${p.reporter}`,
      `Standort:   ${p.area}`,
      `Raum:       ${p.location}`,
      `Priorität:  ${p.priority}`,
      `Eingang:    ${p.entryDate}${p.entryTime ? ` | ${p.entryTime} Uhr` : ''}`,
      '',
      p.description ? `Beschreibung:\n${p.description}` : '',
      '',
      'Diese E-Mail wurde automatisch erzeugt.',
    ].filter(l => l !== '').join('\n');
  }
  if (p.kind === 'due_date_changed') {
    return [
      'DRK Serviceportal',
      '',
      `Ticketnummer: ${p.ticketId}`,
      '',
      `Der Fälligkeitstermin Ihrer Meldung „${p.title}" wurde geändert.`,
      '',
      `Neuer Termin: ${p.newDueDate}`,
      '',
      'Direktlink zu Ihrem Ticket:',
      `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(p.ticketId)}`,
      '',
      'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
    ].join('\n');
  }
  if (p.kind === 'custom') {
    return p.bodyText;
  }
  // ticket_closed
  return [
    'DRK Serviceportal',
    '',
    'Ihre Meldung wurde erfolgreich abgeschlossen.',
    '',
    `  Ticket-Nr.: ${p.ticketId}`,
    `  Betreff:    ${(p as { kind: 'ticket_closed'; ticketId: string; title: string }).title}`,
    '',
    'Direktlink zu Ihrem Ticket:',
    `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(p.ticketId)}`,
    '',
    'Diese E-Mail wurde automatisch erzeugt. Bitte nicht antworten.',
  ].join('\n');
};

const portalDeepLink = (ticketId: string) =>
  `${DRK_TICKET_PORTAL_URL}/?ticket=${encodeURIComponent(ticketId)}`;

/**
 * CTA-Button: bgcolor für Outlook, background+border-radius für moderne Clients.
 * padding nur auf <td> (kein mso-padding-alt).
 */
const portalOpenButtonRowHtml = (ticketId: string) => {
  const href = portalDeepLink(ticketId);
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td bgcolor="${DRK_RED}" style="background:${DRK_RED};border-radius:6px;padding:14px 32px;">
<a href="${href}" style="display:block;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;white-space:nowrap;mso-line-height-rule:exactly;line-height:1.2;">Ticket im Portal &#246;ffnen</a>
</td></tr></table>`;
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const portalOpenButtonWrappedHtml = (ticketId: string, _margin: string) => portalOpenButtonRowHtml(ticketId);
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const portalCtaHtml = (ticketId: string) => portalOpenButtonRowHtml(ticketId);

/**
 * Duales E-Mail-Layout:
 *  <!--[if mso]>        → Outlook Windows: Tabellen-Fallback (600px fix, kein Shadow/Radius)
 *  <!--[if !mso]><!-->  → Moderne Clients: CSS-Design (Shadow, Radius, schönes Layout)
 */
const drkEmailShellHtml = (
  bannerTitle: string,
  innerBodyHtml: string,
  _ticketId: string,
  _footerCtaHtml?: string,
) => `<!DOCTYPE html>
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

const buildDrkBrevoHtml = (p: DrkBrevoMailPayload) => {
  const title = drkBrevoBannerTitle(p);
  if (p.kind === 'ticket_created') {
    const inner = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#333;"><strong>Ticketnummer: ${escapeHtml(p.ticketId)}</strong></p>
<p style="margin:0 0 4px;font-size:14px;color:#555;">Betreff</p>
<p style="margin:0 0 16px;font-size:15px;font-weight:600;color:#222;">${escapeHtml(p.title)}</p>
<p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:#333;">Ihre Meldung ist bei uns eingegangen und befindet sich nun in der Bearbeitung.</p>
${portalOpenButtonWrappedHtml(p.ticketId, '0 0 4px')}
<p style="margin:18px 0 0;font-size:14px;line-height:1.55;color:#444;font-family:Arial,Helvetica,sans-serif;">Mit diesem Button öffnen Sie das Meldeportal. Ihre Ticketnummer ist im Link bereits enthalten – Sie müssen sie <strong>nicht erneut eingeben</strong>.</p>`;
    return drkEmailShellHtml(title, inner, p.ticketId, '');
  }
  if (p.kind === 'ticket_in_progress') {
    const rows = [
      ['Ticket-Nr.', p.ticketId],
      ['Betreff', p.title],
      ['Standort', p.location ? `${p.area} › ${p.location}` : p.area],
      ['Priorität', p.priority],
      ['Bearbeiter', p.technician],
      ['Fälligkeit', p.dueDate],
    ].map(([label, value]) =>
      `<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">${escapeHtml(label)}</td><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#222;font-weight:600;">${escapeHtml(value)}</td></tr>`
    ).join('');
    const descHtml = p.description
      ? `<p style="margin:18px 0 6px;font-size:14px;color:#555;font-weight:600;">Beschreibung</p><p style="margin:0;font-size:14px;line-height:1.6;color:#333;white-space:pre-wrap;">${escapeHtml(p.description)}</p>`
      : '';
    const inner = `
<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#333;">Ihre Meldung wird jetzt bearbeitet. Hier alle Informationen auf einen Blick:</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:4px;">${rows}</table>
${descHtml}
${portalOpenButtonWrappedHtml(p.ticketId, '18px 0 0')}`;
    return drkEmailShellHtml(title, inner, p.ticketId, '');
  }
  if (p.kind === 'staff_note') {
    const inner = `
<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#333;font-family:Arial,Helvetica,sans-serif;"><strong>Ticketnummer: ${escapeHtml(p.ticketId)}</strong></p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#333;font-family:Arial,Helvetica,sans-serif;">Es gibt eine <strong>Neuigkeit</strong> zu Ihrer Meldung:</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 20px;">
<tr><td bgcolor="#faf7f2" style="background:#faf7f2;border-left:4px solid ${DRK_RED};padding:16px 18px;">
<p style="margin:0;font-size:15px;line-height:1.55;color:#222;white-space:pre-wrap;font-family:Arial,Helvetica,sans-serif;">${escapeHtml(p.noteText)}</p>
</td></tr></table>
<p style="margin:20px 0 28px;font-size:14px;line-height:1.55;color:#444;font-family:Arial,Helvetica,sans-serif;">Details und R&#252;ckmeldung erreichen Sie &#252;ber den Button &#8211; Ihre Ticketnummer ist im Link bereits hinterlegt.</p>
${portalOpenButtonWrappedHtml(p.ticketId, '0')}`;
    return drkEmailShellHtml(title, inner, p.ticketId, '');
  }
  if (p.kind === 'admin_new_ticket') {
    const rows = [
      ['Ticket-Nr.', p.ticketId],
      ['Betreff', p.title],
      ['Gemeldet von', p.reporter],
      ['Standort', p.area],
      ['Raum / Bereich', p.location],
      ['Priorität', p.priority],
      ['Eingang', p.entryTime ? `${p.entryDate} | ${p.entryTime} Uhr` : p.entryDate],
    ].map(([label, value]) =>
      `<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">${escapeHtml(label)}</td><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#222;font-weight:600;">${escapeHtml(value)}</td></tr>`
    ).join('');
    const descHtml = p.description
      ? `<p style="margin:18px 0 6px;font-size:14px;color:#555;font-weight:600;">Beschreibung</p><p style="margin:0;font-size:14px;line-height:1.6;color:#333;white-space:pre-wrap;">${escapeHtml(p.description)}</p>`
      : '';
    const inner = `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:4px;">${rows}</table>
${descHtml}`;
    return drkEmailShellHtml(title, inner, p.ticketId, '');
  }
  if (p.kind === 'due_date_changed') {
    const inner = `
<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#333;">Der Fälligkeitstermin Ihrer Meldung hat sich geändert:</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:20px;">
<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">Ticket-Nr.</td><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#222;font-weight:600;">${escapeHtml(p.ticketId)}</td></tr>
<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">Betreff</td><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#222;font-weight:600;">${escapeHtml(p.title)}</td></tr>
<tr><td style="padding:8px 0;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">Neuer Termin</td><td style="padding:8px 0;font-size:15px;color:#222;font-weight:700;">${escapeHtml(p.newDueDate)}</td></tr>
</table>
${portalOpenButtonWrappedHtml(p.ticketId, '0')}`;
    return drkEmailShellHtml(title, inner, p.ticketId, '');
  }
  if (p.kind === 'custom') {
    return drkEmailShellHtml(title, p.bodyHtml, '', '');
  }
  // ticket_closed
  const closedRows = [
    ['Ticket-Nr.', p.ticketId],
    ['Betreff', (p as { kind: 'ticket_closed'; ticketId: string; title: string }).title],
  ].map(([label, value]) =>
    `<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#555;white-space:nowrap;padding-right:16px;">${escapeHtml(label)}</td><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#222;font-weight:600;">${escapeHtml(value)}</td></tr>`
  ).join('');
  const inner = `
<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#333;">Ihre Meldung wurde erfolgreich abgeschlossen.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:20px;">${closedRows}</table>
<p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#444;">Zum Nachlesen oder bei Rückfragen nutzen Sie den Button – Ihr Ticket wird im Portal direkt geöffnet.</p>
${portalOpenButtonWrappedHtml(p.ticketId, '0')}`;
  return drkEmailShellHtml(title, inner, p.ticketId, '');
};

type SendDrkBrevoMailOpts = { silent?: boolean };

/** Brevo: dasselbe HTML wie in `public/email-vorschau.html`, Versand über die Cloud Function (nur für Angemeldete). */
const sendDrkBrevoMailAsync = async (
  to: string,
  subject: string,
  payload: DrkBrevoMailPayload,
  opts?: SendDrkBrevoMailOpts
): Promise<boolean> => {
  const silent = !!opts?.silent;
  const recipient = String(to || '').trim();
  const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient);
  if (!recipient || !isValidEmail) {
    console.warn('Brevo: ungültige oder leere E-Mail-Adresse:', recipient);
    return false;
  }
  const textContent = buildDrkBrevoPlainText(payload);
  const htmlContent = buildDrkBrevoHtml(payload);
  try {
    const sendFn = httpsCallable<
      { to: string; subject: string; htmlContent: string; textContent: string },
      { ok: boolean; messageId?: string }
    >(functions, 'sendBrevoMail');
    const result = await sendFn({ to: recipient, subject, htmlContent, textContent });
    if (!result.data.ok) {
      const detail = 'Unbekannter Fehler';
      emitBrevoMailStatus({ ok: false, status: 0, message: detail });
      if (!silent) window.alert(`E-Mail konnte nicht gesendet werden.\n\n${detail}`);
      return false;
    }
    console.info('Brevo OK', { messageId: result.data.messageId });
    emitBrevoMailStatus({ ok: true });
    return true;
  } catch (err) {
    console.error('Brevo senden fehlgeschlagen:', err);
    const m = String(err);
    emitBrevoMailStatus({ ok: false, status: 0, message: m });
    if (!silent) window.alert(`E-Mail konnte nicht gesendet werden (Netzwerk/Browser-Block).\n\n${m}`);
    return false;
  }
};

const sendDrkBrevoMail = (to: string, subject: string, payload: DrkBrevoMailPayload, opts?: SendDrkBrevoMailOpts) => {
  void sendDrkBrevoMailAsync(to, subject, payload, opts);
};

/**
 * Melder-Portal (nicht angemeldet): nur die Ticketnummer geht an den Server. Empfänger und Inhalt der
 * Eingangsbestätigung nimmt die Cloud Function aus dem gespeicherten Ticket. Freie Mails gehen nur angemeldet.
 */
const sendPortalConfirmationMail = async (ticketId: string): Promise<void> => {
  try {
    await httpsCallable(functions, 'sendBrevoMail')({ kind: 'ticket_created', ticketId });
  } catch (err) {
    console.error('Bestätigungs-Mail fehlgeschlagen:', err);
    window.alert(`Ihre Meldung ist gespeichert (Ticket ${ticketId}).\n\nNur die Bestätigungs-Mail konnte nicht gesendet werden. Bitte notieren Sie sich die Ticketnummer.`);
  }
};

const parseGermanDate = (dateStr: string | undefined): Date | null => {
    if (!dateStr || dateStr === 'N/A') return null;
    const parts = dateStr.split('.');
    if (parts.length === 3) {
        return new Date(parseInt(parts[2], 10), parseInt(parts[1], 10) - 1, parseInt(parts[0], 10));
    }
    return null;
};

/** Reaktiv ohne Wunschtermin: Kalender-Fälligkeit = Eingangstag (TT.MM.JJJJ) + n Kalendertage (Mittag als Anker). */
/** Feiertage Rheinland-Pfalz für ein gegebenes Jahr (algorithmisch berechnet). */
const getRlpHolidays = (year: number): Set<string> => {
  // Ostersonntag nach Gauss/Meeus
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const easter = new Date(year, month - 1, day);
  const addDaysToDate = (base: Date, n: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + n);
  const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const holidays = new Set<string>();
  // Feste Feiertage
  [[1,1],[5,1],[10,3],[11,1],[12,25],[12,26]].forEach(([m,d]) => holidays.add(`${year}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`));
  // Rheinland-Pfalz: bewegliche Feiertage
  [-2, 1, 39, 49, 50, 60].forEach(offset => holidays.add(fmt(addDaysToDate(easter, offset))));
  // Fronleichnam (+60), Allerheiligen (1.11) bereits enthalten
  return holidays;
};

/** Gibt das Datum zurück, das n Werktage (Mo-Fr, keine Feiertage RLP) nach base liegt. */
const addWorkdays = (base: Date, workdays: number): Date => {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 12, 0, 0, 0);
  let added = 0;
  const holidays = getRlpHolidays(d.getFullYear());
  while (added < workdays) {
    d.setDate(d.getDate() + 1);
    // Jahreswechsel: Feiertage neu laden
    const hols = getRlpHolidays(d.getFullYear());
    const iso = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    if (d.getDay() !== 0 && d.getDay() !== 6 && !hols.has(iso)) added++;
  }
  return d;
};

const reactiveDueDateAfterCalendarDaysFromEntry = (entryDateDE: string, _calendarDays: number): Date => {
    const parsed = parseGermanDate(entryDateDE);
    const base = parsed ?? new Date();
    return addWorkdays(base, REACTIVE_DEFAULT_LEAD_DAYS);
};

// ADD THIS HELPER for Safari compatibility
const parseISODate = (dateStr: string | undefined): Date | null => {
    if (!dateStr) return null;
    const parts = dateStr.split('-');
    if (parts.length === 3) {
        // new Date(year, monthIndex, day)
        return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    }
    return null;
}

// ────────────────────────────────────────────────────────────────────────────
// HARTE SICHERHEITS-REGEL für automatische Umverteilung (Abwesenheit/Rückkehr).
// NUR diese drei Status dürfen jemals automatisch einem anderen Bearbeiter
// zugewiesen werden. Abgeschlossen & Zurückgestellt werden NIEMALS automatisch
// angefasst – die wurden bewusst manuell verteilt bzw. abgeschlossen und bleiben
// exakt so, bis ein Mensch sie wieder aufmacht (oder der Melder sie aufschließt).
// Diese Funktion ist die EINZIGE Stelle, an der diese Regel definiert wird –
// alle Umverteilungs-Wege müssen sie benutzen.
const REDISTRIBUTABLE_STATUSES: Status[] = [Status.Offen, Status.InArbeit, Status.Ueberfaellig];
const canRedistribute = (ticket: { status: Status }): boolean =>
    REDISTRIBUTABLE_STATUSES.includes(ticket.status);

const compressImage = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = (event) => {
            const img = new Image();
            img.src = event.target?.result as string;
            img.onload = () => {
                const canvas = document.createElement('canvas');
                // DRK HACK: Drastische Reduzierung der Bildgröße, um das 1MB Firebase-Limit pro Dokument nicht zu sprengen
                const MAX_LONG_EDGE = 600;
                let { width, height } = img;
                if (width > height) {
                    if (width > MAX_LONG_EDGE) {
                        height *= MAX_LONG_EDGE / width;
                        width = MAX_LONG_EDGE;
                    }
                } else {
                    if (height > MAX_LONG_EDGE) {
                        width *= MAX_LONG_EDGE / height;
                        height = MAX_LONG_EDGE;
                    }
                }
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) return reject(new Error('Canvas context not available'));
                ctx.drawImage(img, 0, 0, width, height);
                // Komprimierung hochdrehen (0.4)
                resolve(canvas.toDataURL('image/jpeg', 0.4));
            };
            img.onerror = reject;
        };
        reader.onerror = reject;
    });
};


const getFutureDateInGermanFormat = (days: number): string => {
    const today = new Date(2026, 1, 7); // February is month 1. Changed for Safari.
    today.setDate(today.getDate() + days);
    return today.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

const getFutureDateStringForUpdate = (days: number): string => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

const getFormattedDate = () => {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    // FIX: Corrected padStart call which was missing arguments. It now ensures the day string is padded to 2 digits with a leading zero.
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

// FIX: Made title optional in ticketData to fix type error and handled potential undefined value.
/** Prüft ob ein Keyword als ganzes Wort im Text vorkommt (nicht als Teilstring). */
const keywordMatchesText = (keyword: string, text: string): boolean => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return false;
    // Exakter Wortgrenzen-Vergleich: Keyword muss von Wortgrenzen umgeben sein
    try {
        return new RegExp(`(?<![a-zäöüß])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zäöüß])`, 'i').test(text);
    } catch {
        return text.includes(kw);
    }
};

// ────────────────────────────────────────────────────────────────────────────
// SELBST-LERNENDES ROUTING
// Aus jeder MANUELLEN Zuweisung lernt das System „Schlagwort → Person".
// Schwelle „Mittel": ab LEARN_THRESHOLD gleichen Zuweisungen für ein Schlagwort
// wird ein neues Ticket mit diesem Schlagwort automatisch zugewiesen – sonst
// bleibt es unzugewiesen ('N/A') und wartet auf eine manuelle Zuweisung.
// Manuell angelegte Routing-Regeln haben IMMER Vorrang (siehe assignTicket).
const LEARN_THRESHOLD = 2;

type LearnedRouting = { [keyword: string]: { [technicianName: string]: number } };

const LEARN_STOPWORDS = new Set<string>([
  'der','die','das','und','oder','ist','war','sind','ein','eine','einen','einem','einer','eines',
  'den','dem','des','für','von','vor','nach','bei','mit','aus','auf','zur','zum','beim','sowie',
  'nicht','kein','keine','mehr','sehr','auch','schon','aber','wie','was','wer','wann','warum',
  'dass','weil','wenn','dann','muss','soll','kann','wegen','etwas','hier','dort','sich','man',
  'wir','ich','sie','ihr','uns','euch','ihre','ihren','seine','sein','dieser','diese','dieses',
  'alle','alles','durch','über','unter','ohne','gegen','bzw','usw','etc','bitte','noch','wird',
  'werden','wurde','haben','sowie','bzw',
]);

/** Bedeutungstragende Wörter aus Betreff + Beschreibung (klein, ohne Füllwörter, ohne sehr kurze). */
const extractKeywords = (text: string): string[] => {
  const out = new Set<string>();
  for (const tok of (text || '').toLowerCase().split(/[^a-zäöüß]+/)) {
    const w = tok.trim();
    if (w.length < 4) continue;
    if (LEARN_STOPWORDS.has(w)) continue;
    out.add(w);
  }
  return [...out];
};

/** Wählt aus dem Gelernten einen Bearbeiter – NUR wenn ein Schlagwort die Schwelle erreicht
 *  UND der Gewinner gerade verfügbar ist. Sonst 'N/A' (warten auf manuelle Zuweisung). */
const learnedRoutingPick = (
  fullText: string,
  learned: LearnedRouting | undefined,
  users: User[],
  tickets: Ticket[],
): string => {
  if (!learned) return 'N/A';
  const keywords = extractKeywords(fullText);
  if (keywords.length === 0) return 'N/A';

  const availableNames = new Set(
    users
      .filter(u =>
        (u.role === Role.Technician || u.role === Role.Housekeeping) &&
        u.isActive &&
        u.availability.status === AvailabilityStatus.Available)
      .map(u => u.name)
  );

  // Jedes Schlagwort, dessen Top-Person die Schwelle erreicht UND verfügbar ist, stimmt mit seiner Anzahl.
  const votes = new Map<string, number>();
  for (const kw of keywords) {
    const entry = learned[kw];
    if (!entry) continue;
    let topName = '';
    let topCount = 0;
    for (const [name, count] of Object.entries(entry)) {
      if (count > topCount) { topCount = count; topName = name; }
    }
    if (topName && topCount >= LEARN_THRESHOLD && availableNames.has(topName)) {
      votes.set(topName, (votes.get(topName) || 0) + topCount);
    }
  }
  if (votes.size === 0) return 'N/A';

  // Gewinner = meiste Stimmen; bei Gleichstand der mit geringster aktueller Last.
  let winner = '';
  let bestScore = -1;
  for (const [name, score] of votes.entries()) {
    if (score > bestScore) {
      bestScore = score;
      winner = name;
    } else if (score === bestScore && winner) {
      const loadWinner = tickets.filter(t => t.technician === winner && t.status !== Status.Abgeschlossen).length;
      const loadName = tickets.filter(t => t.technician === name && t.status !== Status.Abgeschlossen).length;
      if (loadName < loadWinner) winner = name;
    }
  }
  return winner || 'N/A';
};

const assignTicket = (
    ticketData: { title?: string; description?: string; },
    users: User[],
    tickets: Ticket[],
    routingRules: RoutingRule[],
    learnedRouting?: LearnedRouting
): string => {
    const fullText = `${ticketData.title || ''} ${ticketData.description || ''}`.toLowerCase();

    // Nur Regeln mit mindestens einem echten Keyword-Match
    const matchedRule = routingRules.find(rule =>
        rule.keyword.split(',').some(kw => keywordMatchesText(kw, fullText))
    );

    // Manuell angelegte Regeln haben Vorrang. Keine Regel getroffen →
    // Gelerntes konsultieren (füllt nur die Lücken). Kein sicheres Lernen → 'N/A' (warten).
    if (!matchedRule) return learnedRoutingPick(fullText, learnedRouting, users, tickets);

    const availableUsers = users.filter(u =>
        (u.role === Role.Technician || u.role === Role.Housekeeping) &&
        u.isActive &&
        u.availability.status === AvailabilityStatus.Available
    );

    // Kandidaten: nur die in der Regel konfigurierten Assignees
    // Wenn die Regel keine Assignees hat → nicht zuweisen
    const pool = (matchedRule.assignees && matchedRule.assignees.length > 0)
        ? availableUsers.filter(u => matchedRule.assignees!.includes(u.name))
        : [];

    if (pool.length === 0) return 'N/A';

    // Den mit der geringsten aktuellen Last zuweisen
    const withLoad = pool.map(tech => ({
        ...tech,
        load: tickets.filter(t => t.technician === tech.name && t.status !== Status.Abgeschlossen).length
    }));
    withLoad.sort((a, b) => a.load - b.load);
    return withLoad[0].name;
};

/** Erkennt die Kategorie automatisch aus Betreff + Beschreibung anhand der Routing-Regeln. */
const inferCategoryFromText = (
  text: string,
  routingRules: RoutingRule[],
  fallbackCategoryId: string
): string => {
  const lower = text.toLowerCase();
  const matched = routingRules.find(r =>
    r.categoryId && r.keyword.split(',').some(kw => kw.trim() && lower.includes(kw.trim().toLowerCase()))
  );
  return matched?.categoryId || fallbackCategoryId;
};

const safeJSONParse = <T,>(key: string, fallback: T): T => {
    try {
        const item = window.localStorage.getItem(key);
        return item ? JSON.parse(item) : fallback;
    } catch (error) {
        console.error(`Error parsing ${key} from localStorage:`, error);
        return fallback;
    }
};

/** Firestore liefert manchmal kein Array — verhindert .map/.filter-Crashes in der UI */
/** Passwörter gehören nicht (mehr) in die Benutzerliste: beim Laden immer entfernen (auch aus alten Zwischenspeichern). */
const stripPassword = (u: User): User => { if (!u || !('password' in u)) return u; const { password: _pw, ...rest } = u as User & { password?: string }; return rest as User; };
/** Rollenprofil aus users/{uid} (nur Admins dürfen es schreiben). Fehlt es oder ist active=false → keine Rechte. */
interface StaffProfile { uid: string; role: Role; name: string; userId: string }
const loadStaffProfile = async (uid: string): Promise<StaffProfile | null> => {
  const snap = await getDoc(doc(db, 'users', uid));
  const d = snap.exists() ? snap.data() : null;
  if (!d || d.active === false || !Object.values(Role).includes(d.role as Role)) return null;
  return { uid, role: d.role as Role, name: String(d.name || ''), userId: String(d.userId || '') };
};
const asUserArray = (value: unknown): User[] => (Array.isArray(value) ? (value as User[]).map(stripPassword) : MOCK_USERS);
const completionStampNow = () => {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return {
    completionDate: d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    completionTime: `${hh}:${mm}`,
  };
};

/** Reaktive Meldungen ohne Wunschtermin: Vorlauf in Kalendertagen nach Eingang. */
const REACTIVE_DEFAULT_LEAD_DAYS = 2;

/** Strengste SLA-Regel pro Kategorie (kürzeste Antwortzeit) → deren Priorität; sonst null. */
const inferStrictestSlaPriorityForCategory = (categoryId: string | undefined, slaMatrix: SLARule[]): Priority | null => {
  if (!categoryId || !Array.isArray(slaMatrix) || slaMatrix.length === 0) return null;
  const rules = slaMatrix.filter((r) => r.categoryId === categoryId);
  if (rules.length === 0) return null;
  return [...rules].sort((a, b) => a.responseTimeHours - b.responseTimeHours)[0].priority;
};

/** Reaktiv ohne Wunschtermin: Eingang (Kalender) + 5 Tage vs. kürzeste SLA-Frist — gleiche Logik wie bei Neuanlage. */
const computeReactiveDueDateWithoutWunsch = (
  entryDateDE: string,
  categoryId: string | undefined,
  slaMatrix: SLARule[]
): string => {
  const deadlineCal = reactiveDueDateAfterCalendarDaysFromEntry(entryDateDE, REACTIVE_DEFAULT_LEAD_DAYS);
  const rulesForCat = slaMatrix.filter((r) => r.categoryId === categoryId);
  let deadlineSla: Date | null = null;
  if (rulesForCat.length > 0) {
    const minHours = Math.min(...rulesForCat.map((r) => r.responseTimeHours));
    const d = new Date();
    d.setHours(d.getHours() + minHours);
    deadlineSla = d;
  }
  const chosen =
    deadlineSla !== null && deadlineSla.getTime() < deadlineCal.getTime() ? deadlineSla : deadlineCal;
  return chosen.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

const normalizeTicket = (t: Ticket): Ticket => {
  const techRaw = typeof t.technician === 'string' ? t.technician : 'N/A';
  const technician = techRaw.trim() || 'N/A';
  const completionTimeRaw = t.completionTime;
  const completionTimeNorm =
    typeof completionTimeRaw === 'string' && completionTimeRaw.trim() ? completionTimeRaw.trim() : undefined;
  const reporterEmailRaw = typeof t.reporter_email === 'string' ? t.reporter_email.trim() : '';
  const base: Ticket = {
    ...t,
    technician,
    area: typeof t.area === 'string' ? t.area.trim() : t.area,
    location: typeof t.location === 'string' ? t.location.trim() : t.location,
    reporter: typeof t.reporter === 'string' ? t.reporter.trim() : t.reporter,
  };
  const coTechnicians = Array.isArray(t.coTechnicians)
    ? t.coTechnicians
        .filter((name): name is string => typeof name === 'string')
        .map(name => name.trim())
        .filter(name => name && name !== 'N/A' && normalizePersonName(name) !== normalizePersonName(technician))
        .filter((name, index, values) => values.findIndex(other => normalizePersonName(other) === normalizePersonName(name)) === index)
    : [];
  if (coTechnicians.length) base.coTechnicians = coTechnicians;
  else delete (base as Partial<Ticket>).coTechnicians;
  if (reporterEmailRaw) {
    base.reporter_email = reporterEmailRaw;
  } else {
    delete (base as Partial<Ticket>).reporter_email;
  }
  if (completionTimeNorm !== undefined) {
    base.completionTime = completionTimeNorm;
  } else {
    delete (base as Partial<Ticket>).completionTime;
  }
  return base;
};
const asTicketArray = (value: unknown): Ticket[] =>
  Array.isArray(value) ? (value as Ticket[]).map(normalizeTicket) : [];
const asLocationArray = (value: unknown): Location[] =>
  Array.isArray(value) ? (value as Location[]) : [];
const asAssetArray = (value: unknown): Asset[] => (Array.isArray(value) ? (value as Asset[]) : []);
const asPlanArray = (value: unknown): MaintenancePlan[] =>
  Array.isArray(value) ? (value as MaintenancePlan[]) : [];

const mergeAppSettingsRemote = (value: unknown, prev: AppSettings): AppSettings => {
  if (!value || typeof value !== 'object') return prev;
  const v = value as Partial<AppSettings>;
  return {
    ...DEFAULT_APP_SETTINGS,
    ...prev,
    ...v,
    ticketCategories: Array.isArray(v.ticketCategories) ? v.ticketCategories : prev.ticketCategories,
    slaMatrix: Array.isArray(v.slaMatrix) ? v.slaMatrix : prev.slaMatrix,
    routingRules: Array.isArray(v.routingRules) ? v.routingRules : prev.routingRules,
    learnedRouting: (v.learnedRouting && typeof v.learnedRouting === 'object') ? v.learnedRouting : prev.learnedRouting,
    routineSchedules: Array.isArray(v.routineSchedules)
      ? v.routineSchedules.map((remoteS: RoutineSchedule) => {
          const localS = prev.routineSchedules?.find(s => s.id === remoteS.id);
          // Keep the more recent lastGenerated so a just-generated ticket isn't overwritten by stale remote data
          if (localS && (localS.lastGenerated ?? '') > (remoteS.lastGenerated ?? '')) {
            return { ...remoteS, lastGenerated: localS.lastGenerated, rotationCursor: localS.rotationCursor };
          }
          return remoteS;
        })
      : prev.routineSchedules ?? [],
    routineDayCompletions: Array.isArray(v.routineDayCompletions)
      ? v.routineDayCompletions
      : prev.routineDayCompletions ?? [],
    portalMaintenance: v.portalMaintenance ?? prev.portalMaintenance,
    portalConfig: { ...DEFAULT_APP_SETTINGS.portalConfig, ...prev.portalConfig, ...v.portalConfig },
    dueDateRules: v.dueDateRules ?? prev.dueDateRules,
  };
};

const App: React.FC = () => {
  const isServiceTeamRole = (role: Role) => role === Role.Technician || role === Role.Housekeeping;
  const [showPortalOverlay, setShowPortalOverlay] = useState<boolean>(() => {
    try {
      return new URLSearchParams(window.location.search).has('ticket');
    } catch {
      return false;
    }
  });

  // --- Main Data State ---
  const [tickets, setTickets] = useState<Ticket[]>(() =>
    safeJSONParse<Ticket[]>(LOCAL_STORAGE_KEY_TICKETS, []).map(normalizeTicket)
  );
  const [completedTickets, setCompletedTickets] = useState<Ticket[]>([]);
  const [routineTickets, setRoutineTickets] = useState<Ticket[]>(() =>
    safeJSONParse<Ticket[]>(LOCAL_STORAGE_KEY_ROUTINE_TICKETS, []).map(normalizeTicket)
  );
  const [users, setUsers] = useState<User[]>(() => asUserArray(safeJSONParse(LOCAL_STORAGE_KEY_USERS, [])));

  // --- Anmeldung (Firebase Auth) ---
  // 'loading'   : Anmeldestatus wird noch ermittelt (kurzer Ladebildschirm)
  // 'anonymous' : Melder-Portal – darf NUR das öffentliche Dokument lesen, Tickets anlegen/ergänzen
  // 'staff'     : angemeldete Mitarbeitende – alle Daten-Listener laufen, Rolle kommt aus users/{uid}
  const [authState, setAuthState] = useState<'loading' | 'anonymous' | 'staff'>('loading');
  const [staffProfile, setStaffProfile] = useState<StaffProfile | null>(null);
  const loginInFlightRef = useRef(false);
  const authStateRef = useRef<'loading' | 'anonymous' | 'staff'>('loading');
  authStateRef.current = authState;
  const staffRoleRef = useRef<Role | null>(null);
  staffRoleRef.current = staffProfile?.role ?? null;
  const [portalPublic, setPortalPublic] = useState<PortalPublic | null>(null);
  const [publicReady, setPublicReady] = useState(false);

  const currentUserRef = useRef<User | null>(null);
  /** Aktuelle Person: Rolle/Name aus dem Rollenprofil (maßgeblich), Rest aus der Benutzerliste. Bleibt identisch, solange sich Id/Name/Rolle nicht ändern. */
  const currentUser = useMemo<User | null>(() => {
    if (!staffProfile) { currentUserRef.current = null; return null; }
    const listed = users.find((u) => u.id === staffProfile.userId);
    const next: User = {
      ...(listed ?? { id: staffProfile.userId || staffProfile.uid, skills: [], isActive: true, availability: { status: AvailabilityStatus.Available, leaveUntil: null } }),
      name: listed?.name ?? staffProfile.name,
      role: staffProfile.role,
    } as User;
    const prev = currentUserRef.current;
    if (prev && prev.id === next.id && prev.name === next.name && prev.role === next.role) return prev;
    currentUserRef.current = next;
    return next;
  }, [staffProfile, users]);

  useEffect(() => {
    // Altlast entfernen: früher lag die angemeldete Person samt Klartext-Passwort im localStorage.
    try { localStorage.removeItem('currentUser'); } catch { /* ignore */ }
    return onAuthStateChanged(auth, async (fbUser) => {
      if (loginInFlightRef.current) return; // handleLogin erledigt das selbst
      if (!fbUser) { setStaffProfile(null); setAuthState('anonymous'); return; }
      try {
        const profile = await loadStaffProfile(fbUser.uid);
        if (profile) { setStaffProfile(profile); setAuthState('staff'); }
        else { await signOut(auth); setStaffProfile(null); setAuthState('anonymous'); } // Konto ohne (aktives) Rollenprofil
      } catch (err) {
        console.error('Anmeldestatus konnte nicht geprüft werden:', err);
        setStaffProfile(null); setAuthState('anonymous'); // z. B. offline – Portal zeigen, Sitzung nicht beenden
      }
    });
  }, []);
  const [locations, setLocations] = useState<Location[]>(() => safeJSONParse(LOCAL_STORAGE_KEY_LOCATIONS, []));
  const [assets, setAssets] = useState<Asset[]>(() => safeJSONParse(LOCAL_STORAGE_KEY_ASSETS, []));
  const [maintenancePlans, setMaintenancePlans] = useState<MaintenancePlan[]>(() => safeJSONParse(LOCAL_STORAGE_KEY_PLANS, []));
  const [appSettings, setAppSettings] = useState<AppSettings>(() => ({ ...DEFAULT_APP_SETTINGS, ...safeJSONParse(LOCAL_STORAGE_KEY_SETTINGS, {}) }));
  const [completionDocs, setCompletionDocs] = useState<Record<string, Record<string, RoutineDayCompletion>>>({});
  const routineCompletions = useMemo(() => flattenCompletionDocs(completionDocs), [completionDocs]);
  /** undefined = noch nicht geladen, null = Haken noch nicht in den neuen Speicher übertragen */
  const [completionsMigratedAt, setCompletionsMigratedAt] = useState<string | null | undefined>(undefined);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isInitialized, setIsInitialized] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState<Date | null>(null);
  const [rpHolidayYmdList, setRpHolidayYmdList] = useState<string[]>([]);
  /** Admin: sichtbarer Hinweis wenn Brevo (Transaktions-Mail) nicht funktioniert */
  const [brevoAdminAlert, setBrevoAdminAlert] = useState<{ message: string; status: number } | null>(null);
  const [brevoAlertSuppressed, setBrevoAlertSuppressed] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismissToast = (id: string) => setToasts(prev => prev.filter(t => t.id !== id));
  const addToast = (toast: Omit<Toast, 'id'>) => setToasts(prev => [...prev, { ...toast, id: `${Date.now()}-${Math.random()}` }]);
  const [drkEvents, setDrkEvents] = useState<DrkEvent[]>([]);
  const [eventsLoadError, setEventsLoadError] = useState<string | null>(null);
  /** Sidebar-Status wie „Synchronisiert“ */
  const [brevoMailOk, setBrevoMailOk] = useState<boolean | null>(null);
  const [brevoMailLastChecked, setBrevoMailLastChecked] = useState<Date | null>(null);
  const isRemoteUpdate = useRef(false);
  const appDataReadyRef = useRef(false);
  // true, sobald die einmaligen Daten-Migrationen erledigt sind (aus app_data gelesen oder
  // gerade abgeschlossen). Steuert das Überspringen der teuren completed_tickets-Voll-Scans.
  const migrationsDoneRef = useRef(false);
  const ticketsSnapshotReadyRef = useRef(false);
  const completedSnapshotReadyRef = useRef(false);
  const routineSnapshotReadyRef = useRef(false);
  const deletedTicketIdsRef = useRef<Set<string>>(
    new Set<string>(safeJSONParse<string[]>(LOCAL_STORAGE_KEY_DELETED_IDS, []))
  );
  const prevUsersRef = useRef<User[]>(users);
  const dayAfterCheckRef = useRef(false);

  const _today = new Date();
  const [completedMonth, setCompletedMonth] = useState<number>(_today.getMonth() + 1); // 1–12
  const [completedYear, setCompletedYear] = useState<number>(_today.getFullYear());
  const [isLoadingCompleted, setIsLoadingCompleted] = useState<boolean>(false);
  const [completedLoadError, setCompletedLoadError] = useState<string | null>(null);
  const [reportYearTickets, setReportYearTickets] = useState<Ticket[]>([]);
  const [reportLoadedYear, setReportLoadedYear] = useState<number | null>(null);
  const [isLoadingReportYear, setIsLoadingReportYear] = useState(false);

  // Hilfsfunktion: DD.MM.YYYY → YYYY-MM-DD (für closedAt-Migration)
  const germanDateToIso = (d: string | undefined): string | null => {
    if (!d || d === 'N/A') return null;
    const p = d.split('.');
    if (p.length !== 3) return null;
    const year = p[2].length === 2 ? `20${p[2]}` : p[2];
    return `${year}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}`;
  };

  const loadCompletedTicketsForMonth = useCallback(async (month: number, year: number) => {
    setIsLoadingCompleted(true);
    setCompletedLoadError(null);
    try {
      // Schritt 1: Einmaliger closedAt-Backfill für Alt-Tickets.
      // ACHTUNG Firestore-Lesekosten: dieser Voll-Scan der GESAMTEN completed_tickets-Sammlung
      // lief früher bei JEDEM Monatswechsel + jedem Laden. Da neu abgeschlossene Tickets ihr
      // closedAt beim Schließen setzen (commitTicketUpdate), ist der Backfill reine Alt-Daten-
      // Migration und nur nötig, solange der Einmal-Schalter (migrationsDoneRef) nicht gesetzt ist.
      if (!migrationsDoneRef.current) {
        const allSnap = await getDocs(collection(db, 'completed_tickets'));
        const toMigrate = allSnap.docs.filter(d => {
          const data = d.data() as Ticket;
          return !data.closedAt && (data.completionDate || data.entryDate);
        });
        if (toMigrate.length > 0) {
          await Promise.all(toMigrate.map(d => {
            const data = d.data() as Ticket;
            const iso = germanDateToIso(data.completionDate) ?? germanDateToIso(data.entryDate);
            if (!iso) return Promise.resolve();
            return setDoc(doc(db, 'completed_tickets', d.id), { ...data, closedAt: iso });
          }));
        }
      }

      // Schritt 2: Monatsabfrage per closedAt
      const start = `${year}-${String(month).padStart(2, '0')}-01`;
      const endMonth = month === 12 ? 1 : month + 1;
      const endYear = month === 12 ? year + 1 : year;
      const end = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
      const q = query(
        collection(db, 'completed_tickets'),
        where('closedAt', '>=', start),
        where('closedAt', '<', end)
      );
      const snapshot = await getDocs(q);
      const loaded = snapshot.docs
        .filter(d => !deletedTicketIdsRef.current.has(d.id))
        .map(d => normalizeTicket(d.data() as Ticket));
      setCompletedTickets(loaded);
    } catch (e) {
      console.error('loadCompletedTicketsForMonth error:', e);
      const isQuotaExceeded = (e as { code?: string } | null)?.code === 'resource-exhausted';
      setCompletedLoadError(isQuotaExceeded
        ? 'Die abgeschlossenen Tickets sind weiterhin gespeichert, können im Moment aber nicht geladen werden. Bitte später erneut versuchen.'
        : 'Die abgeschlossenen Tickets konnten vorübergehend nicht geladen werden. Bitte erneut versuchen.');
    } finally {
      setIsLoadingCompleted(false);
    }
  }, []);

  const loadYearForReports = useCallback(async (year: number) => {
    setIsLoadingReportYear(true);
    try {
      const start = `${year}-01-01`;
      const end = `${year + 1}-01-01`;
      const q = query(
        collection(db, 'completed_tickets'),
        where('closedAt', '>=', start),
        where('closedAt', '<', end)
      );
      const snapshot = await getDocs(q);
      const loaded = snapshot.docs
        .filter(d => !deletedTicketIdsRef.current.has(d.id))
        .map(d => normalizeTicket(d.data() as Ticket));
      setReportYearTickets(loaded);
      setReportLoadedYear(year);
    } catch (e) {
      console.error('loadYearForReports error:', e);
    } finally {
      setIsLoadingReportYear(false);
    }
  }, []);

  useEffect(() => {
    const load = () => {
      const y = new Date().getFullYear();
      fetchRpHolidays([y - 1, y, y + 1])
        .then((s) => setRpHolidayYmdList(Array.from(s)))
        .catch(() => setRpHolidayYmdList([]));
    };
    load();
    const onVis = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Push-Benachrichtigungen anfordern (einmalig beim Login als Admin)
  useEffect(() => {
    if (currentUser?.role !== Role.Admin) return;
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }, [currentUser?.role]);

  useEffect(() => {
    const onStatus = (ev: Event) => {
      const e = ev as CustomEvent<BrevoMailStatusDetail>;
      const d = e.detail;
      if (!d) return;
      setBrevoMailLastChecked(new Date());
      if (d.ok) {
        setBrevoAdminAlert(null);
        setBrevoAlertSuppressed(false);
        setBrevoMailOk(true);
      } else {
        setBrevoAlertSuppressed(false);
        setBrevoAdminAlert({ message: d.message || 'Fehler', status: d.status ?? 0 });
        setBrevoMailOk(false);
        // Push-Benachrichtigung senden
        if ('Notification' in window && Notification.permission === 'granted') {
          const n = new Notification('DRK Serviceportal – E-Mail inaktiv', {
            body: 'Der E-Mail-Versand über Brevo ist ausgefallen. Bitte in Brevo prüfen und reaktivieren.',
            icon: '/icon-192.png',
            tag: 'brevo-down',
          });
          n.onclick = () => {
            window.open('https://app.brevo.com', '_blank');
            n.close();
          };
        }
      }
    };
    window.addEventListener(BREVO_MAIL_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(BREVO_MAIL_STATUS_EVENT, onStatus);
  }, []);

  /** Admin: gespeicherten letzten Fehler anzeigen (z. B. nach Reload) */
  useEffect(() => {
    if (currentUser?.role !== Role.Admin) {
      setBrevoAdminAlert(null);
      return;
    }
    const stored = readStoredBrevoMailError();
    if (stored) setBrevoAdminAlert(stored);
  }, [currentUser?.role]);

  /** Admin: Brevo-API regelmäßig prüfen (ohne Mail), damit deaktivierte Keys sofort auffallen */
  useEffect(() => {
    if (!isInitialized || currentUser?.role !== Role.Admin) return;
    const healthFn = httpsCallable<Record<string, never>, { ok: boolean; status: number; message: string }>(
      functions, 'checkBrevoHealth'
    );
    let cancelled = false;
    const run = async () => {
      const r = await checkBrevoAccountApi(healthFn);
      if (cancelled) return;
      setBrevoMailLastChecked(new Date());
      if (!r.ok) {
        emitBrevoMailStatus({ ok: false, status: r.status, message: r.message });
      } else {
        emitBrevoMailStatus({ ok: true });
      }
    };
    void run();
    const id = window.setInterval(run, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [isInitialized, currentUser?.role]);

  // --- Stale-Ticket-Erinnerungen (Admin, einmal beim Start) ---
  useEffect(() => {
    if (!isInitialized || currentUser?.role !== Role.Admin || tickets.length === 0) return;

    const STALE_DAYS = 5; // Tage ohne Aktivität
    const REMINDER_COOLDOWN_DAYS = 3; // nicht öfter als alle 3 Tage erinnern
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStr = today.toISOString().split('T')[0];

    // Letzte Aktivität aus Notizen ermitteln
    const getLastActivity = (t: Ticket): Date => {
      if (t.notes && t.notes.length > 0) {
        // Notiz-Format: "Text (Person am DD.MM.YYYY, HH:MM)" oder "Text (Person DD.MM.YYYY, HH:MM)"
        const lastNote = t.notes[t.notes.length - 1];
        const dateMatch = lastNote.match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
        if (dateMatch) {
          const [, d, m, y] = dateMatch;
          const year = y.length === 2 ? 2000 + Number(y) : Number(y);
          const parsed = new Date(year, Number(m) - 1, Number(d));
          if (!isNaN(parsed.getTime())) return parsed;
        }
      }
      // Fallback: Erstelldatum
      if (t.entryDate) {
        const p = t.entryDate.split('.');
        if (p.length === 3) {
          const d = new Date(Number(p[2]), Number(p[1]) - 1, Number(p[0]));
          if (!isNaN(d.getTime())) return d;
        }
      }
      return new Date(0);
    };

    const diffDays = (a: Date, b: Date) => Math.floor((b.getTime() - a.getTime()) / 86400000);

    // Stale Tickets filtern
    const stale = tickets.filter(t => {
      if (t.status === Status.Abgeschlossen || t.status === Status.Zurueckgestellt) return false;
      if (t.status === Status.Ueberfaellig) return false; // bekommt schon die Überfällig-Mail (functions/ueberfaelligMail.js)
      if (!t.technician || t.technician === 'N/A') return false;
      const lastActivity = getLastActivity(t);
      const daysSinceActivity = diffDays(lastActivity, today);
      if (daysSinceActivity < STALE_DAYS) return false;
      // Cooldown: nicht erneut senden wenn schon kürzlich erinnert
      if (t.reminderSentAt) {
        const lastReminder = new Date(t.reminderSentAt);
        if (diffDays(lastReminder, today) < REMINDER_COOLDOWN_DAYS) return false;
      }
      return true;
    });

    if (stale.length === 0) return;

    // Gruppiert nach Techniker → eine E-Mail pro Person
    const byTechnician = new Map<string, Ticket[]>();
    stale.forEach(t => {
      if (!byTechnician.has(t.technician)) byTechnician.set(t.technician, []);
      byTechnician.get(t.technician)!.push(t);
    });

    byTechnician.forEach(async (techTickets, techName) => {
      // E-Mail-Adresse des Technikers
      const techUser = users.find(u => u.name === techName);
      const email = techUser?.email;
      if (!email) return; // Kein Email → überspringen

      const ticketLines = techTickets.map(t => {
        const lastAct = getLastActivity(t);
        const days = diffDays(lastAct, today);
        return `• Ticket #${t.id} – ${t.title} (${t.area}, ${t.priority}, seit ${days} Tagen ohne Aktivität)`;
      }).join('\n');

      const subject = `Erinnerung: ${techTickets.length} Ticket${techTickets.length > 1 ? 's' : ''} warten auf Bearbeitung`;
      const textContent = [
        `Hallo ${techName},`,
        '',
        `folgende Tickets haben seit ${STALE_DAYS}+ Tagen keine Aktivität:`,
        '',
        ticketLines,
        '',
        'Bitte diese Tickets zeitnah bearbeiten oder den Status aktualisieren.',
        '',
        'DRK Serviceportal',
      ].join('\n');

      const bodyHtml = `
        <p>Hallo <strong>${techName}</strong>,</p>
        <p>folgende Tickets haben seit mindestens <strong>${STALE_DAYS} Tagen</strong> keine Aktivität und warten auf Bearbeitung:</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <tr style="background:#f5f5f5;"><th style="text-align:left;padding:6px 8px;border:1px solid #ddd;">Ticket</th><th style="text-align:left;padding:6px 8px;border:1px solid #ddd;">Betreff</th><th style="padding:6px 8px;border:1px solid #ddd;">Standort</th><th style="padding:6px 8px;border:1px solid #ddd;">Priorität</th><th style="padding:6px 8px;border:1px solid #ddd;">Inaktiv seit</th></tr>
          ${techTickets.map(t => {
            const days = diffDays(getLastActivity(t), today);
            return `<tr><td style="padding:6px 8px;border:1px solid #ddd;">#${t.id}</td><td style="padding:6px 8px;border:1px solid #ddd;">${t.title}</td><td style="padding:6px 8px;border:1px solid #ddd;">${t.area}</td><td style="padding:6px 8px;border:1px solid #ddd;">${t.priority}</td><td style="padding:6px 8px;border:1px solid #ddd;">${days} Tage</td></tr>`;
          }).join('')}
        </table>
        <p style="margin-top:16px;">Bitte diese Tickets zeitnah bearbeiten oder den Status aktualisieren.</p>
      `;
      // Unterstützt mehrere kommagetrennte Adressen (z.B. "ali@x.de, torsten@x.de")
      const emailAddresses = email.split(',').map(e => e.trim()).filter(Boolean);
      const results = await Promise.all(
        emailAddresses.map(addr => sendDrkBrevoMailAsync(addr, subject, {
          kind: 'custom',
          subject,
          bodyHtml,
          bodyText: textContent,
        }, { silent: true }))
      );
      const ok = results.some(r => r);

      if (ok) {
        // reminderSentAt auf allen erinnerten Tickets setzen
        techTickets.forEach(t => {
          saveTicketToFirebase({ ...t, reminderSentAt: todayStr });
        });
      }
    });
  // Nur beim ersten Laden (isInitialized wechselt von false→true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInitialized]);

  // --- Firebase Sync Logic ---
  // Läuft NUR für angemeldete Mitarbeitende. Beim Abmelden werden die Listener beendet und alle
  // personenbezogenen/betrieblichen Daten aus dem Speicher und dem Zwischenspeicher des Browsers entfernt.
  useEffect(() => {
    if (authState !== 'staff') return;
    appDataReadyRef.current = false;
    ticketsSnapshotReadyRef.current = false;
    completedSnapshotReadyRef.current = false;
    routineSnapshotReadyRef.current = false;
    const tryMarkInitialized = () => {
      if (appDataReadyRef.current && ticketsSnapshotReadyRef.current && completedSnapshotReadyRef.current && routineSnapshotReadyRef.current) {
        setIsInitialized(true);
      }
    };

    const fetchData = async () => {
      setIsSyncing(true);
      try {
        // Load non-ticket app data
        const querySnapshot = await getDocs(collection(db, 'app_data'));
        // Einmal-Schalter prüfen: sind die teuren Daten-Migrationen bereits erledigt?
        // (Flag liegt selbst im app_data-Snapshot — kein zusätzlicher Lesezugriff nötig.)
        const migFlagDoc = querySnapshot.docs.find((d) => d.id === APP_DATA_KEY_MIGRATIONS_DONE);
        migrationsDoneRef.current = migFlagDoc?.data()?.value?.done === true;
        const migDoc = querySnapshot.docs.find((d) => d.id === ROUTINE_COMPLETIONS_MIGRATION_DOC);
        setCompletionsMigratedAt(migDoc?.data()?.value?.migratedAt ?? null);
        const loadedCompletionDocs: Record<string, Record<string, RoutineDayCompletion>> = {};
        querySnapshot.docs.forEach((d) => {
          if (d.id.startsWith(ROUTINE_COMPLETIONS_DOC_PREFIX)) loadedCompletionDocs[d.id] = d.data().value || {};
        });
        setCompletionDocs((prev) => ({ ...loadedCompletionDocs, ...prev }));
        if (!querySnapshot.empty) {
          isRemoteUpdate.current = true;
          querySnapshot.forEach((d) => {
            const key = d.id;
            const value = d.data().value;
            switch (key) {
              case LOCAL_STORAGE_KEY_USERS:
                setUsers(asUserArray(value));
                break;
              case LOCAL_STORAGE_KEY_LOCATIONS:
                setLocations(asLocationArray(value));
                break;
              case LOCAL_STORAGE_KEY_ASSETS:
                setAssets(asAssetArray(value));
                break;
              case LOCAL_STORAGE_KEY_PLANS:
                setMaintenancePlans(asPlanArray(value));
                break;
              case LOCAL_STORAGE_KEY_SETTINGS:
                setAppSettings((prev) => mergeAppSettingsRemote(value, prev));
                break;
              case 'deleted-ticket-ids':
                (Array.isArray(value) ? value as string[] : []).forEach((id: string) => deletedTicketIdsRef.current.add(id));
                persistDeletedIds();
                break;
              case 'portal-public':
                portalPublicRemoteRef.current = stableStringify(value);
                break;
            }
          });
          setLastSyncTime(new Date());
          setTimeout(() => { isRemoteUpdate.current = false; }, 100);

          // Race-condition safety: onSnapshot for tickets/routine_tickets may have already fired
          // before fetchData() finished loading the deleted-ticket-ids blocklist from Firestore.
          // Re-filter both collections now that deletedTicketIdsRef is fully populated.
          if (deletedTicketIdsRef.current.size > 0) {
            setTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
            setRoutineTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
            setCompletedTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
          }
        }

        // Einmalige Daten-Migrationen — NUR ausführen, solange der Einmal-Schalter nicht gesetzt ist.
        // Diese lasen früher bei JEDEM Laden die kompletten Sammlungen tickets/completed_tickets/
        // routine_tickets ein (Hauptquelle der hohen Firestore-Lesekosten, da completed_tickets
        // unbegrenzt wächst). Nach einmaligem Lauf wird der Schalter in app_data gesetzt und der
        // gesamte Block bei künftigen Ladevorgängen übersprungen.
        if (!migrationsDoneRef.current) {
          // Load current state of all ticket collections
          const [ticketsCollSnap, completedCollSnap, routineCollSnap] = await Promise.all([
            getDocs(collection(db, 'tickets')),
            getDocs(collection(db, 'completed_tickets')),
            getDocs(collection(db, 'routine_tickets')),
          ]);

          // Migration from old app_data array format:
          // Write any ticket from the old doc that doesn't yet exist in either collection
          const oldDoc = querySnapshot.docs.find((d) => d.id === LOCAL_STORAGE_KEY_TICKETS);
          if (oldDoc) {
            const oldTickets = asTicketArray(oldDoc.data().value);
            const existingIds = new Set([
              ...ticketsCollSnap.docs.map((d) => d.id),
              ...completedCollSnap.docs.map((d) => d.id),
              ...routineCollSnap.docs.map((d) => d.id),
            ]);
            const missing = oldTickets.filter(
              (t) => !existingIds.has(t.id) && !deletedTicketIdsRef.current.has(t.id)
            );
            if (missing.length > 0) {
              console.log(`Migrating ${missing.length} missing tickets from old format…`);
              await Promise.all(
                missing.map((t) => {
                  let target: string;
                  if (t.status === Status.Abgeschlossen) {
                    target = 'completed_tickets';
                  } else if (t.origin === 'routine') {
                    target = 'routine_tickets';
                  } else {
                    target = 'tickets';
                  }
                  return setDoc(doc(db, target, t.id), JSON.parse(JSON.stringify(t)));
                })
              );
            }
          }

          // Migration: move any completed tickets still in tickets/ to completed_tickets/
          const toMigrate = ticketsCollSnap.docs.filter((d) => {
            const t = d.data() as Ticket;
            return t.status === Status.Abgeschlossen && !deletedTicketIdsRef.current.has(d.id);
          });
          if (toMigrate.length > 0) {
            console.log(`Moving ${toMigrate.length} completed tickets to completed_tickets/…`);
            await Promise.all(
              toMigrate.map(async (d) => {
                await setDoc(doc(db, 'completed_tickets', d.id), d.data());
                await deleteDoc(doc(db, 'tickets', d.id));
              })
            );
          }

          // Migration: move any routine tickets still in tickets/ to routine_tickets/
          const routineToMigrate = ticketsCollSnap.docs.filter((d) => {
            const t = d.data() as Ticket;
            return t.origin === 'routine' && t.status !== Status.Abgeschlossen && !deletedTicketIdsRef.current.has(d.id);
          });
          if (routineToMigrate.length > 0) {
            console.log(`Moving ${routineToMigrate.length} routine tickets to routine_tickets/…`);
            await Promise.all(
              routineToMigrate.map(async (d) => {
                await setDoc(doc(db, 'routine_tickets', d.id), d.data());
                await deleteDoc(doc(db, 'tickets', d.id));
              })
            );
          }

          // Migration: move any routine tickets still in completed_tickets/ to routine_tickets/ ...
          // Actually completed routine tickets stay in completed_tickets/ per spec — no migration needed here.

          // Cleanup: remove any documents that are in the deleted-ticket-ids blocklist but still
          // physically exist in Firestore (e.g. previous delete failed due to network issues).
          if (deletedTicketIdsRef.current.size > 0) {
            const allCollSnaps: Array<{ snap: typeof ticketsCollSnap; coll: string }> = [
              { snap: ticketsCollSnap, coll: 'tickets' },
              { snap: completedCollSnap, coll: 'completed_tickets' },
              { snap: routineCollSnap, coll: 'routine_tickets' },
            ];
            for (const { snap, coll } of allCollSnaps) {
              const ghostDocs = snap.docs.filter((d) => deletedTicketIdsRef.current.has(d.id));
              if (ghostDocs.length > 0) {
                console.log(`Cleaning up ${ghostDocs.length} ghost document(s) from ${coll}/…`);
                await Promise.all(
                  ghostDocs.map((d) => deleteDoc(doc(db, coll, d.id)).catch(() => {}))
                );
              }
            }
          }

          // Migrationen erfolgreich durchgelaufen → Einmal-Schalter in app_data setzen, damit die
          // teuren Voll-Scans bei künftigen Ladevorgängen komplett entfallen. Bei einem Fehler oben
          // greift der catch-Zweig und der Schalter bleibt ungesetzt → nächster Start versucht es erneut.
          await setDoc(doc(db, 'app_data', APP_DATA_KEY_MIGRATIONS_DONE), {
            value: { done: true },
            updated_at: new Date().toISOString(),
          });
          migrationsDoneRef.current = true;
        }

        appDataReadyRef.current = true;
        tryMarkInitialized();
      } catch (err) {
        console.error('Error fetching from Firebase:', err);
        appDataReadyRef.current = true;
        tryMarkInitialized();
      } finally {
        setIsSyncing(false);
        // Aktuellen Monat der abgeschlossenen Tickets laden — bewusst HIER (nach dem Migrations-/
        // Einmal-Schalter-Check), damit der einmalige closedAt-Backfill-Voll-Scan in
        // loadCompletedTicketsForMonth nicht bei jedem Laden erneut anläuft. migrationsDoneRef
        // ist an dieser Stelle bereits aus app_data gesetzt (bzw. die Migration ist durchgelaufen).
        const now = new Date();
        void loadCompletedTicketsForMonth(now.getMonth() + 1, now.getFullYear());
      }
    };

    fetchData();

    // Real-time listener for non-ticket app data
    const unsubscribeAppData = onSnapshot(collection(db, 'app_data'), (snapshot) => {
      isRemoteUpdate.current = true;
      let hasChanges = false;
      const completionChanges: Record<string, Record<string, RoutineDayCompletion> | null> = {};
      snapshot.docChanges().forEach((change) => {
        if (change.doc.id.startsWith(ROUTINE_COMPLETIONS_DOC_PREFIX)) {
          completionChanges[change.doc.id] = change.type === 'removed' ? null : (change.doc.data().value || {});
          return;
        }
        if (change.doc.id === ROUTINE_COMPLETIONS_MIGRATION_DOC && change.type !== 'removed') {
          setCompletionsMigratedAt(change.doc.data().value?.migratedAt ?? null);
          return;
        }
        if (change.type === 'added' || change.type === 'modified') {
          const key = change.doc.id;
          const value = change.doc.data().value;
          switch (key) {
            case LOCAL_STORAGE_KEY_USERS:
              hasChanges = true;
              setUsers(asUserArray(value));
              break;
            case LOCAL_STORAGE_KEY_LOCATIONS:
              hasChanges = true;
              setLocations(asLocationArray(value));
              break;
            case LOCAL_STORAGE_KEY_ASSETS:
              hasChanges = true;
              setAssets(asAssetArray(value));
              break;
            case LOCAL_STORAGE_KEY_PLANS:
              hasChanges = true;
              setMaintenancePlans(asPlanArray(value));
              break;
            case LOCAL_STORAGE_KEY_SETTINGS:
              hasChanges = true;
              setAppSettings((prev) => mergeAppSettingsRemote(value, prev));
              break;
            case 'portal-public':
              portalPublicRemoteRef.current = stableStringify(value);
              break;
            case 'deleted-ticket-ids':
              hasChanges = true;
              (Array.isArray(value) ? value as string[] : []).forEach((id: string) => deletedTicketIdsRef.current.add(id));
              persistDeletedIds();
              setTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
              setCompletedTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
              setRoutineTickets((prev) => prev.filter((t) => !deletedTicketIdsRef.current.has(t.id)));
              break;
          }
        }
      });
      if (Object.keys(completionChanges).length > 0) {
        setCompletionDocs((prev) => {
          const next = { ...prev };
          Object.entries(completionChanges).forEach(([id, v]) => { if (v === null) delete next[id]; else next[id] = v; });
          return next;
        });
      }
      if (hasChanges) {
        setLastSyncTime(new Date());
        setTimeout(() => { isRemoteUpdate.current = false; }, 100);
      } else {
        isRemoteUpdate.current = false;
      }
    }, (error) => {
      console.error('Firebase app_data onSnapshot error:', error);
    });

    // Real-time listener for individual ticket documents
    const unsubscribeTickets = onSnapshot(collection(db, 'tickets'), (snapshot) => {
      isRemoteUpdate.current = true;
      const changes = snapshot.docChanges();

      if (!ticketsSnapshotReadyRef.current) {
        // Initial snapshot: replace state with all tickets, filtered by deletion blocklist
        const allTickets = snapshot.docs
          .filter((d) => !deletedTicketIdsRef.current.has(d.id))
          .map((d) => normalizeTicket(d.data() as Ticket));
        setTickets(allTickets);
        ticketsSnapshotReadyRef.current = true;
        tryMarkInitialized();
      } else if (changes.length > 0) {
        setTickets((prev) => {
          let next = [...prev];
          changes.forEach((change) => {
            if (change.type === 'added' || change.type === 'modified') {
              if (deletedTicketIdsRef.current.has(change.doc.id)) return; // permanently deleted
              const ticket = normalizeTicket(change.doc.data() as Ticket);
              const idx = next.findIndex((t) => t.id === ticket.id);
              if (idx >= 0) next[idx] = ticket;
              else next = [ticket, ...next];
            } else if (change.type === 'removed') {
              next = next.filter((t) => t.id !== change.doc.id);
            }
          });
          return next;
        });
        setLastSyncTime(new Date());
      }
      setTimeout(() => { isRemoteUpdate.current = false; }, 100);
    }, (error) => {
      console.error('Firebase tickets onSnapshot error:', error);
      if (!ticketsSnapshotReadyRef.current) {
        ticketsSnapshotReadyRef.current = true;
        tryMarkInitialized();
      }
    });

    // Abgeschlossene Tickets werden nicht live geladen – nur monatsweise per loadCompletedTicketsForMonth
    completedSnapshotReadyRef.current = true;
    tryMarkInitialized();
    const unsubscribeCompleted = () => {}; // Kein aktiver Listener

    const unsubscribeRoutine = onSnapshot(collection(db, 'routine_tickets'), (snapshot) => {
      isRemoteUpdate.current = true;
      const changes = snapshot.docChanges();

      if (!routineSnapshotReadyRef.current) {
        const allRoutine = snapshot.docs
          .filter((d) => !deletedTicketIdsRef.current.has(d.id))
          .map((d) => normalizeTicket(d.data() as Ticket));
        setRoutineTickets(allRoutine);
        routineSnapshotReadyRef.current = true;
        tryMarkInitialized();
      } else if (changes.length > 0) {
        setRoutineTickets((prev) => {
          let next = [...prev];
          changes.forEach((change) => {
            if (change.type === 'added' || change.type === 'modified') {
              if (deletedTicketIdsRef.current.has(change.doc.id)) return;
              const ticket = normalizeTicket(change.doc.data() as Ticket);
              const idx = next.findIndex((t) => t.id === ticket.id);
              if (idx >= 0) next[idx] = ticket;
              else next = [ticket, ...next];
            } else if (change.type === 'removed') {
              next = next.filter((t) => t.id !== change.doc.id);
            }
          });
          return next;
        });
        setLastSyncTime(new Date());
      }
      setTimeout(() => { isRemoteUpdate.current = false; }, 100);
    }, (error) => {
      console.error('Firebase routine_tickets onSnapshot error:', error);
      if (!routineSnapshotReadyRef.current) {
        routineSnapshotReadyRef.current = true;
        tryMarkInitialized();
      }
    });

    // (Der initiale Monats-Load der abgeschlossenen Tickets passiert jetzt am Ende von
    // fetchData — siehe finally-Block oben — damit der Einmal-Schalter vorher feststeht.)

    // Veranstaltungen live laden
    const unsubscribeEvents = onSnapshot(collection(db, 'events'), (snapshot) => {
      const evs: DrkEvent[] = snapshot.docs.map(d => ({ id: d.id, ...d.data() } as DrkEvent));
      setDrkEvents(evs.sort((a, b) => a.date.localeCompare(b.date)));
      setEventsLoadError(null);
    }, (error) => {
      console.error('Firebase events onSnapshot error:', error);
      setEventsLoadError('Die Veranstaltungen sind weiterhin gespeichert, können im Moment aber nicht geladen werden. Bitte später erneut versuchen.');
    });

    return () => {
      unsubscribeAppData();
      unsubscribeTickets();
      unsubscribeCompleted();
      unsubscribeRoutine();
      unsubscribeEvents();
      // Abmeldung: Daten aus dem Speicher nehmen (gemeinsam genutzte PCs)
      setIsInitialized(false);
      setTickets([]); setCompletedTickets([]); setRoutineTickets([]);
      setUsers([]); setLocations([]); setAssets([]); setMaintenancePlans([]);
      setAppSettings({ ...DEFAULT_APP_SETTINGS });
      setCompletionDocs({}); setDrkEvents([]); setSelectedTicket(null);
      clearLocalDataCaches();
    };
  }, [authState]);

  // Melder-Portal (nicht angemeldet): ein einziges öffentliches Dokument, sonst nichts.
  useEffect(() => {
    if (authState !== 'anonymous') return;
    clearLocalDataCaches();
    return onSnapshot(doc(db, 'app_data', 'portal-public'), (snap) => {
      setPortalPublic((snap.exists() ? (snap.data().value as PortalPublic) : null) ?? null);
      setPublicReady(true);
    }, (error) => {
      console.error('portal-public konnte nicht geladen werden:', error);
      setPublicReady(true);
    });
  }, [authState]);

  const syncToFirebase = async (key: string, value: any) => {
    if (isRemoteUpdate.current || !isInitialized || authStateRef.current !== 'staff') return;
    // Benutzerliste und Standorte dürfen nur Admins schreiben (Regeln); andere Rollen gar nicht erst versuchen.
    if ((key === LOCAL_STORAGE_KEY_USERS || key === LOCAL_STORAGE_KEY_LOCATIONS) && staffRoleRef.current !== Role.Admin) return;
    try {
      const sanitizedValue = JSON.parse(JSON.stringify(value));
      await setDoc(doc(db, 'app_data', key), { value: sanitizedValue, updated_at: new Date().toISOString() });
      setLastSyncTime(new Date());
    } catch (err) {
      console.error(`Error syncing ${key} to Firebase:`, err);
    }
  };

  // --- UI State ---
  const [filters, setFilters] = useState({ area: 'Alle', technician: 'Alle', priority: 'Alle', status: 'Alle', reporter: 'Alle', search: '', origin: 'Alle' });
  const [groupBy, setGroupBy] = useState<GroupableKey | 'none'>('none');
  const [currentView, setCurrentView] = useState('dashboard');
  const [isSidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth < 768);
  const [theme, setTheme] = useState('light');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [selectedTicketIds, setSelectedTicketIds] = useState<string[]>([]);
  /** Offener Bestätigungsdialog vor Abschluss (Entwurf mit Status „Abgeschlossen“). */
  const [completeOrderDialog, setCompleteOrderDialog] = useState<{ draft: Ticket } | null>(null);

  // Bearbeiter sollen nach Refresh nicht im Admin-Dashboard landen.
  useEffect(() => {
    if (!currentUser) return;
    if (!isServiceTeamRole(currentUser.role)) return;
    if (
      currentView === 'dashboard' ||
      currentView === 'reports' ||
      currentView === 'techniker' ||
      currentView === 'settings'
    ) {
      setCurrentView('tech-dashboard');
    }
    // zurueckgestellt is allowed for all roles — no redirect
  }, [currentUser, currentView]);

  // Beim Wechsel zur Erledigt-Ansicht den gewählten Monat neu laden
  useEffect(() => {
    if (currentView === 'erledigt') {
      void loadCompletedTicketsForMonth(completedMonth, completedYear);
    }
  }, [currentView]);

  // --- Effects to persist state ---
  useEffect(() => { document.documentElement.setAttribute('data-theme', theme); }, [theme]);

  // Migration for old data
  useEffect(() => {
    if (!isInitialized) return;

    setAppSettings(prev => {
      let changed = false;
      const next = { ...prev };

      // appName
      if (!next.appName || next.appName === 'DRK Facility Dashboard') {
        next.appName = 'DRK Serviceportal';
        changed = true;
      }

      // Category name migrations
      const catRenames: Record<string, string> = {
        'Sicherheit': 'Sicherheit / Brandschutz',
        'IT-Infrastruktur': 'IT / EDV',
        'Komfort': 'Hauswirtschaft',
        'Gebäudetechnik': 'Haustechnik',
      };
      const newCats = (next.ticketCategories || []).map(c => {
        if (catRenames[c.name]) { changed = true; return { ...c, name: catRenames[c.name] }; }
        return c;
      });
      // Add missing categories
      const missingCats = [
        { id: 'cat-garten', name: 'Garten / Außen', default_priority: Priority.Niedrig },
        { id: 'cat-sonstiges', name: 'Sonstiges', default_priority: Priority.Niedrig },
      ].filter(nc => !newCats.some(c => c.id === nc.id));
      if (missingCats.length > 0) changed = true;
      next.ticketCategories = [...newCats, ...missingCats];

      return changed ? next : prev;
    });
  }, [isInitialized]);

  useEffect(() => {
    // Nur Admins halten die Benutzerliste instand (nur sie dürfen sie schreiben).
    if (isInitialized && authState === 'staff') {
      if (staffProfile?.role === Role.Admin) setUsers(prev => {
          let changed = false;
          // Fest angelegte Konten konsistent halten: Namen normalisieren (Tickets referenzieren sie).
          // Passwörter gibt es hier nicht mehr – die Anmeldung läuft über Firebase Auth.
          const fixUser = (u: User, wantName: string, nameAliases?: string[]): User => {
            const okNames = nameAliases || [wantName];
            if (!okNames.includes(u.name)) { changed = true; return { ...u, name: wantName }; }
            return u;
          };
          const updated = prev.filter(u => u.id !== 'user-5').map(u => {
            if (u.id === 'user-2') return fixUser(u, 'Heiko Saupert');
            if (u.id === 'user-3') return fixUser(u, 'Ali Najafi');
            if (u.id === 'user-4') return fixUser(u, 'Torsten Isselhard');
            if (u.id === 'user-1') return fixUser(u, 'admin', ['admin', 'Admin']);
            return u;
          });
          return (changed || updated.length !== prev.length) ? updated : prev;
        });

        setTickets(prev => {
          let changed = false;
          const updated = prev.map(t => {
            let newTech = t.technician;
            if (newTech === 'Heiko') newTech = 'Heiko Saupert';
            if (newTech === 'Torsten') newTech = 'Torsten Isselhard';
            if (newTech === 'Ali') newTech = 'Ali Najafi';
            
            let newId = t.id;
            if (newId.startsWith('M-')) {
               newId = newId.substring(2);
            }

            if (newTech !== t.technician || newId !== t.id) {
              changed = true;
              return { ...t, technician: newTech, id: newId };
            }
            return t;
          });
          return changed ? updated : prev;
        });
      }
    }, [isInitialized, authState, staffProfile?.role]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_TICKETS, JSON.stringify(tickets));
    // syncToFirebase(LOCAL_STORAGE_KEY_TICKETS, tickets);
  }, [tickets]);

  // completedTickets werden nicht mehr im localStorage gecacht (monatsweise Ladung per getDocs)

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_ROUTINE_TICKETS, JSON.stringify(routineTickets));
  }, [routineTickets]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_USERS, JSON.stringify(users));
    syncToFirebase(LOCAL_STORAGE_KEY_USERS, users);
  }, [users]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_LOCATIONS, JSON.stringify(locations));
    syncToFirebase(LOCAL_STORAGE_KEY_LOCATIONS, locations);
  }, [locations]);
  
  useEffect(() => { 
    localStorage.setItem(LOCAL_STORAGE_KEY_ASSETS, JSON.stringify(assets));
    // syncToFirebase(LOCAL_STORAGE_KEY_ASSETS, assets);
  }, [assets]);
  
  useEffect(() => { 
    localStorage.setItem(LOCAL_STORAGE_KEY_PLANS, JSON.stringify(maintenancePlans));
    // syncToFirebase(LOCAL_STORAGE_KEY_PLANS, maintenancePlans);
  }, [maintenancePlans]);
  
  useEffect(() => { 
    localStorage.setItem(LOCAL_STORAGE_KEY_SETTINGS, JSON.stringify(appSettings));
   // syncToFirebase(LOCAL_STORAGE_KEY_SETTINGS, appSettings);
  }, [appSettings]);

  // --- Core App Logic Effects ---
  // Automatic Ticket Re-assignment on Technician Leave OR Return
  useEffect(() => {
      const prevUsers = prevUsersRef.current;
      if (!prevUsers || prevUsers.length === 0) {
          prevUsersRef.current = users;
          return;
      }

      // 1. Handle Absence
      const newlyAbsentUsers = users.filter(user => {
          const prevUser = prevUsers.find(p => p.id === user.id);
          return prevUser && 
              prevUser.availability && 
              user.availability &&
              prevUser.availability.status !== AvailabilityStatus.OnLeave &&
              user.availability.status === AvailabilityStatus.OnLeave;
      });

      if (newlyAbsentUsers.length > 0) {
          console.log("Redistribution triggered for:", newlyAbsentUsers.map(u => u.name));
          
          setTickets(currentTickets => {
              let ticketsToUpdate = [...currentTickets];
              let updated = false;
              let movedTotal = 0;

              const availableTechnicians = users.filter(u => 
                  (u.role === Role.Technician || u.role === Role.Housekeeping) && 
                  u.isActive && 
                  u.availability && 
                  (u.availability.status === AvailabilityStatus.Available)
              );

              if (availableTechnicians.length === 0) {
                  console.warn("No available technicians for redistribution.");
                  alert("Warnung: Ein Bearbeiter ist jetzt abwesend, aber es gibt keine verfügbaren Kollegen für die Umverteilung!");
                  return currentTickets; 
              }

              const techLoadMap = new Map<string, number>();
              availableTechnicians.forEach(tech => {
                  const currentLoad = currentTickets.filter(t => t.technician === tech.name && t.status !== Status.Abgeschlossen).length;
                  techLoadMap.set(tech.name, currentLoad);
              });

              newlyAbsentUsers.forEach(absentUser => {
                  const leaveUntilDate = parseISODate(absentUser.availability.leaveUntil);
                  if (leaveUntilDate) leaveUntilDate.setHours(23, 59, 59, 999);

                  const criticalTickets = currentTickets.filter(t => {
                      // Zentrale Regel: NIE Abgeschlossen/Zurückgestellt automatisch umverteilen
                      if (t.technician !== absentUser.name || !canRedistribute(t)) return false;
                      if (!leaveUntilDate) return true;
                      if (t.priority === Priority.Hoch) return true;
                      if (t.status === Status.Ueberfaellig) return true;
                      if (t.dueDate) {
                          const dueDate = parseGermanDate(t.dueDate);
                          if (dueDate && dueDate.getTime() <= leaveUntilDate.getTime()) return true;
                      }
                      return false;
                  });

                  if (criticalTickets.length > 0) {
                      criticalTickets.forEach(ticket => {
                          availableTechnicians.sort((a, b) => (techLoadMap.get(a.name) || 0) - (techLoadMap.get(b.name) || 0));
                          const targetTech = availableTechnicians[0];
                          if (targetTech) {
                              const ticketIndex = ticketsToUpdate.findIndex(t => t.id === ticket.id);
                              if (ticketIndex !== -1) {
                                  const date = new Date();
                                  const formattedDate = date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
                                  const formattedTime = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
                                  const note = `AUTO-UMVERTEILUNG: Von ${absentUser.name} an ${targetTech.name}. Grund: Abwesend bis ${absentUser.availability.leaveUntil || 'unbekannt'}. (${formattedDate}, ${formattedTime})`;
                                  ticketsToUpdate[ticketIndex] = { ...ticketsToUpdate[ticketIndex], technician: targetTech.name, notes: [...(ticketsToUpdate[ticketIndex].notes || []), note] };
                                  updated = true;
                                  movedTotal++;
                                  techLoadMap.set(targetTech.name, (techLoadMap.get(targetTech.name) || 0) + 1);
                              }
                          }
                      });
                  }
              });

              if (updated) {
                  alert(`Erfolg: ${movedTotal} Tickets wurden automatisch umverteilt.`);
                  ticketsToUpdate.forEach((t, i) => { if (t !== currentTickets[i]) saveTicketToFirebase(t, currentTickets[i]); });
                  return ticketsToUpdate;
              }
              return currentTickets;
          });
      }

      // 2. Rückkehr (Verfügbarkeit/Aktivierung): BEWUSST KEINE automatische Umverteilung mehr.
      // Nutzer-Entscheidung (21.06.2026): Wenn ein abwesender Mitarbeiter zurückkommt, werden ihm
      // die Aufträge MANUELL zugewiesen — das System zieht NICHT mehr automatisch offene Tickets
      // abwesender Kollegen zur Lastverteilung an den Rückkehrer. Die frühere „Rückkehr-Lastverteilung"
      // wurde hier entfernt. NICHT wieder einbauen.
      //
      // Weiterhin aktiv (separat, gewollt):
      //  • Abwesenheits-Umverteilung oben (Schritt 1) — aktive Tickets gehen bei Abwesenheit an Kollegen.
      //  • „Wartet auf Rückkehr" (parkedForReturnOf) — bewusst einem Abwesenden zugewiesene Tickets
      //    kommen bei seiner Rückkehr automatisch zurück (eigener Effekt unten).

      prevUsersRef.current = users;
  }, [users, appSettings.routingRules]);

  // Auto-Rückkehr: Tickets, die an einen Abwesenden zugewiesen (geparkt) wurden, kommen automatisch
  // wieder als „Offen" zurück, sobald diese Person wieder VERFÜGBAR ist. State-basiert (nicht an ein
  // Übergangs-Event gebunden) → robust auch nach Reload. Fasst NUR Tickets mit parkedForReturnOf an,
  // niemals manuell zurückgestellte.
  useEffect(() => {
      const availableNames = new Set(
          users
              .filter(u => (u.role === Role.Technician || u.role === Role.Housekeeping) && u.isActive && u.availability?.status === AvailabilityStatus.Available)
              .map(u => u.name)
      );
      const toRestore = tickets.filter(t =>
          t.parkedForReturnOf && t.status === Status.Zurueckgestellt && availableNames.has(t.parkedForReturnOf)
      );
      if (toRestore.length === 0) return;

      const d = new Date();
      const stamp = `${d.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' })}, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`;
      setTickets(prev => {
          let changed = false;
          const next = prev.map(t => {
              if (t.parkedForReturnOf && t.status === Status.Zurueckgestellt && availableNames.has(t.parkedForReturnOf)) {
                  changed = true;
                  return {
                      ...t,
                      status: Status.Offen,
                      parkedForReturnOf: undefined,
                      parkedAt: undefined,
                      notes: [...(t.notes || []), `RÜCKKEHR: ${t.parkedForReturnOf} ist zurück – Aufgabe wieder offen (${stamp}).`],
                  };
              }
              return t;
          });
          if (!changed) return prev;
          next.forEach((t, i) => { if (t !== prev[i]) saveTicketToFirebase(t, prev[i]); });
          return next;
      });
  }, [tickets, users]);

  // Maintenance Scheduler Simulation
  useEffect(() => {
    const today = new Date(2026, 1, 7); // Changed for Safari
    today.setHours(0,0,0,0);
    const todayStr = today.toISOString().split('T')[0];
    
    const duePlans = maintenancePlans.filter(plan => {
        const lastGenerated = parseISODate(plan.lastGenerated); // Changed for Safari
        if (!lastGenerated) return false;
        const nextDueDate = new Date(lastGenerated);
        nextDueDate.setDate(nextDueDate.getDate() + plan.intervalDays);
// FIX: Use .getTime() for robust date comparison to resolve arithmetic operation error.
        return nextDueDate.getTime() <= today.getTime();
    });

    if (duePlans.length > 0) {
        void (async () => {
        for (const plan of duePlans) {
            const asset = assets.find(a => a.id === plan.assetId);
            if(!asset) continue;
            
            const location = locations.find(l => l.id === asset.locationId);

// FIX: Changed type annotation of newTicket to match function parameter and added missing categoryId.
            const newTicket: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority } = {
                ticketType: 'preventive',
                origin: 'maintenance',
                title: `Wartung: ${asset.name}`,
                area: location?.name || 'Unbekannt',
                location: asset.details.type,
                reporter: 'System',
                dueDate: '', // Will be set by SLA logic
                technician: 'N/A', // Will be set by routing logic
                priority: plan.ticketPriority,
                description: plan.taskDescription,
                categoryId: 'cat-gebaeudetechnik',
            };
            
            const ticketId = await handleAddNewTicket(newTicket, true);
            if (ticketId) setMaintenancePlans(prev => prev.map(p => p.id === plan.id ? { ...p, lastGenerated: todayStr } : p));
        }
        })();
    }
  }, []); // Runs once on app load

  const routineGenerationRunning = useRef(false);
  // Routine Schedules (Serientermine): Fälligkeit inkl. Startdatum, monatlich/jährlich, RP-Feiertags-Verschiebung
  useEffect(() => {
    if (!isInitialized) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStr = localISODate(today);

    // Serienaufträge werden nur an Werktagen (Mo–Fr) erzeugt.
    // Sa/So: kein Ticket – die Verschiebung auf Montag übernimmt isRoutineDueOnCalendarDay.
    const todayDow = today.getDay();
    if (todayDow === 0 || todayDow === 6) return;

    const schedules = (appSettings.routineSchedules || []) as Array<RoutineSchedule & { recurrence?: any }>;
    if (schedules.length === 0) return;
    // Erst erzeugen, wenn alle Rotationen fest verankert sind (siehe Rotations-Umstellung unten).
    if (schedules.some(s => s.enabled && (s.assignment?.type ?? 'rotate') === 'rotate' && s.rotationOffset === undefined)) return;

    const rpSet = new Set(rpHolidayYmdList);

    if (routineGenerationRunning.current) return;
    routineGenerationRunning.current = true;
    void (async () => {
    try {
    const updatedSchedules = [...schedules];
    let changed = false;

    for (const [idx, schedule] of schedules.entries()) {
      if (schedule.lastGenerated === todayStr) continue;
      if (!isRoutineDueOnCalendarDay(schedule, today, rpSet)) continue;
      // Safety: skip if a ticket for this schedule was already created today
      // Use todayStr (ISO YYYY-MM-DD) to compare against entryDate stored as DD.MM.YYYY
      const [y, m, d] = todayStr.split('-');
      const todayDE = `${d}.${m}.${y}`;
      const alreadyCreatedToday = routineTickets.some(
        t => t.routineScheduleId === schedule.id && t.entryDate === todayDE
      );
      if (alreadyCreatedToday) continue;

      // Feste Rotation: Person ergibt sich aus dem Datum (auf allen Geräten gleich, kein Zähler).
      const pool = getRoutinePool(schedule, users);
      const picked = getRoutineAssigneeDisplayName(schedule, pool, todayStr, rpSet);
      const assigned = picked === '—' ? 'N/A' : picked;

      const newTicket: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority } = {
        ticketType: 'preventive',
        origin: 'routine',
        routineScheduleId: schedule.id,
        title: schedule.title || 'Serientermin',
        area: schedule.area || 'Alle',
        location: schedule.location || '',
        reporter: 'System',
        dueDate: '',
        technician: assigned,
        priority: Priority.Mittel,
        description: schedule.description,
        categoryId: 'cat-gebaeudetechnik',
      };

      const ticketId = await handleAddNewTicket(newTicket, true);
      if (!ticketId) { updatedSchedules[idx] = schedule; continue; }
      updatedSchedules[idx] = { ...updatedSchedules[idx], lastGenerated: todayStr } as any;
      changed = true;
    }

    if (changed) {
      setAppSettings(prev => ({ ...prev, routineSchedules: prev.routineSchedules.map(current => {
        const index = schedules.findIndex(old => old.id === current.id);
        if (index < 0 || JSON.stringify(current) !== JSON.stringify(schedules[index])) return current;
        return updatedSchedules[index];
      }) }));
    }
    } finally { routineGenerationRunning.current = false; }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tickets intentionally accessed via closure; adding to deps would re-run on every ticket save
  }, [isInitialized, appSettings.routineSchedules, users, rpHolidayYmdList]);

  // Automatically set tickets to overdue and back
  useEffect(() => {
    if (!isInitialized) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let wasChanged = false;
    const updatedTickets = tickets.map(ticket => {
        if (ticket.status === Status.Abgeschlossen || ticket.status === Status.Zurueckgestellt) {
            return ticket;
        }

        const dueDate = parseGermanDate(ticket.dueDate);
        if (!dueDate) return ticket;

        const isPastDue = dueDate.getTime() < today.getTime();

        if (isPastDue && ticket.status !== Status.Ueberfaellig) {
            wasChanged = true;
            return { ...ticket, status: Status.Ueberfaellig };
        } else if (!isPastDue && ticket.status === Status.Ueberfaellig) {
            wasChanged = true;
            return { ...ticket, status: Status.InArbeit };
        }

        return ticket;
    });

    if (wasChanged) {
      setTickets(updatedTickets);
      updatedTickets.forEach((t, i) => { if (t !== tickets[i]) saveTicketToFirebase(t, tickets[i]); });
    }
  }, [tickets, isInitialized]);

  // Einmalige Migration beim Laden: Event-Ticket-Titel mit aktuellem Veranstaltungsnamen synchronisieren
  const eventTitleSyncDoneRef = useRef(false);
  useEffect(() => {
    if (!isInitialized || eventTitleSyncDoneRef.current) return;
    if (tickets.length === 0 || drkEvents.length === 0) return;
    eventTitleSyncDoneRef.current = true;
    const eventMap = new Map(drkEvents.map(e => [e.id, e]));
    tickets.forEach(ticket => {
      if (ticket.origin !== 'event' || !ticket.eventId) return;
      const ev = eventMap.get(ticket.eventId);
      if (!ev) return;
      const task = ev.tasks.find(t => t.ticketId === ticket.id);
      const expectedTitle = task && task.label && task.label !== task.assignee
        ? `[${ev.title}] ${task.label}`
        : `[${ev.title}]`;
      if (ticket.title !== expectedTitle) {
        void updateDoc(doc(db, 'tickets', ticket.id), { title: expectedTitle });
      }
    });
  }, [isInitialized, tickets, drkEvents]);

  // Abschluss-Mail für Veranstaltungen: wenn alle Aufgaben erledigt sind
  useEffect(() => {
    if (!isInitialized || drkEvents.length === 0) return;
    const completedIds = new Set(completedTickets.map(t => t.id));
    drkEvents.forEach(ev => {
      if (!ev.reporterEmail || ev.completionMailSent || ev.archivedAt) return;
      const taskTickets = ev.tasks.filter(t => t.ticketId);
      if (taskTickets.length === 0) return;
      const allDone = taskTickets.every(t => completedIds.has(t.ticketId!));
      if (!allDone) return;
      // Alle Aufgaben erledigt → Abschluss-Mail senden + Flag setzen
      void updateDoc(doc(db, 'events', ev.id), { completionMailSent: true });
      const dateParts = ev.date.split('-');
      const dateDE = `${dateParts[2]}.${dateParts[1]}.${dateParts[0]}`;
      const timeStr = ev.time ? ` · ${ev.time}${ev.timeTo ? `–${ev.timeTo}` : ''} Uhr` : '';
      const taskLines = ev.tasks.filter(t => t.assignee !== 'N/A').map(t => `• ${t.label !== t.assignee ? t.label + ' (' + t.assignee + ')' : t.assignee}`).join('\n');
      sendDrkBrevoMail(
        ev.reporterEmail,
        `Veranstaltung abgeschlossen: ${ev.title} am ${dateDE}`,
        {
          kind: 'custom',
          subject: `Veranstaltung abgeschlossen: ${ev.title} am ${dateDE}`,
          bodyText: `Alle Aufgaben für Ihre Veranstaltung wurden erledigt.\n\nVeranstaltung: ${ev.title}\nDatum: ${dateDE}${timeStr}\nOrt: ${ev.location || '–'}\n\nErledigte Aufgaben:\n${taskLines || '–'}`,
          bodyHtml: `<p>Alle Aufgaben für Ihre Veranstaltung wurden erledigt.</p><table style="border-collapse:collapse;width:100%;margin:12px 0"><tr><td style="padding:4px 8px;font-weight:600;color:#555">Veranstaltung</td><td style="padding:4px 8px">${escapeHtml(ev.title)}</td></tr><tr><td style="padding:4px 8px;font-weight:600;color:#555">Datum</td><td style="padding:4px 8px">${dateDE}${escapeHtml(timeStr)}</td></tr><tr><td style="padding:4px 8px;font-weight:600;color:#555">Ort</td><td style="padding:4px 8px">${escapeHtml(ev.location || '–')}</td></tr></table><p style="font-weight:600;margin-top:16px">Erledigte Aufgaben:</p><ul style="margin:4px 0;padding-left:20px">${ev.tasks.filter(t => t.assignee !== 'N/A').map(t => `<li>${escapeHtml(t.label !== t.assignee ? t.label + ' (' + t.assignee + ')' : t.assignee)}</li>`).join('')}</ul>`,
        },
        { silent: true }
      );
    });
  }, [isInitialized, drkEvents, completedTickets]);

  // Automatically set routine tickets to overdue and back
  useEffect(() => {
    if (!isInitialized) return;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let wasChanged = false;
    const updatedRoutineTickets = routineTickets.map(ticket => {
        if (ticket.status === Status.Abgeschlossen || ticket.status === Status.Zurueckgestellt) {
            return ticket;
        }

        const dueDate = parseGermanDate(ticket.dueDate);
        if (!dueDate) return ticket;

        const isPastDue = dueDate.getTime() < today.getTime();

        if (isPastDue && ticket.status !== Status.Ueberfaellig) {
            wasChanged = true;
            return { ...ticket, status: Status.Ueberfaellig };
        } else if (!isPastDue && ticket.status === Status.Ueberfaellig) {
            wasChanged = true;
            return { ...ticket, status: Status.InArbeit };
        }

        return ticket;
    });

    if (wasChanged) {
      setRoutineTickets(updatedRoutineTickets);
      updatedRoutineTickets.forEach((t, i) => { if (t !== routineTickets[i]) saveTicketToFirebase(t, routineTickets[i]); });
    }
  }, [routineTickets, isInitialized]);

const handleAppSettingsChange = (updater: React.SetStateAction<AppSettings>) => {
  setAppSettings((prev) => {
    const next =
      typeof updater === 'function'
        ? (updater as (prevState: AppSettings) => AppSettings)(prev)
        : updater;

    localStorage.setItem(
      LOCAL_STORAGE_KEY_SETTINGS,
      JSON.stringify(next)
    );

    void setDoc(
      doc(db, 'app_data', LOCAL_STORAGE_KEY_SETTINGS),
      {
        value: JSON.parse(JSON.stringify(next)),
        updated_at: new Date().toISOString(),
      }
    )
      .then(() => {
        setLastSyncTime(new Date());
        console.log('Einstellungen gespeichert');
      })
      .catch((err) => {
        console.error('Fehler beim Speichern der Einstellungen:', err);
      });

    return next;
  });
};

  // Serienauftrag anlegen/bearbeiten bzw. löschen – direkt aus der Serienaufträge-Ansicht.
  /**
   * Ändert die Einstellungen per Transaktion auf dem AKTUELLEN Server-Stand. `mutate` muss rein sein
   * (keine Mails o. Ä.), da es bei Konflikten erneut läuft. Verhindert, dass ein Gerät mit
   * veraltetem Stand fremde Änderungen überschreibt.
   */
  const patchSettings = (mutate: (s: AppSettings) => AppSettings) => {
    setAppSettings((prev) => mutate(prev));
    const ref = doc(db, 'app_data', LOCAL_STORAGE_KEY_SETTINGS);
    void runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const remote = mergeAppSettingsRemote(snap.data().value, DEFAULT_APP_SETTINGS);
      tx.set(ref, { value: JSON.parse(JSON.stringify(mutate(remote))), updated_at: new Date().toISOString() });
    })
      .then(() => setLastSyncTime(new Date()))
      .catch((err) => console.error('Einstellungen konnten nicht gespeichert werden:', err));
  };

  const reportRoutineSaveError = (err: unknown) => {
    console.error('Serienauftrag-Haken konnte nicht gespeichert werden:', err);
    addToast({ type: 'assigned', title: 'Haken nicht gespeichert', message: 'Verbindung prüfen und erneut abhaken.' });
  };

  /** Bis die alten Haken übertragen sind, zählen alter und neuer Speicher gemeinsam. */
  const effectiveCompletions = useMemo(() => {
    if (completionsMigratedAt) return routineCompletions;
    const map = new Map<string, RoutineDayCompletion>();
    (appSettings.routineDayCompletions || []).forEach((c) => map.set(completionKey(c), c));
    routineCompletions.forEach((c) => map.set(completionKey(c), c));
    return [...map.values()];
  }, [completionsMigratedAt, routineCompletions, appSettings.routineDayCompletions]);

  const addNotifyKeys = (keys: string[]) => {
    if (keys.length === 0) return;
    patchSettings((s) => ({ ...s, routineNotifySent: [...new Set([...(s.routineNotifySent || []), ...keys])].slice(-ROUTINE_NOTIFY_MAX) }));
  };
  const removeNotifyKey = (scheduleId: string, ymd: string) => {
    const key = `${scheduleId}|${ymd}`;
    if (!(appSettings.routineNotifySent || []).includes(key)) return;
    patchSettings((s) => ({ ...s, routineNotifySent: (s.routineNotifySent || []).filter((k) => k !== key) }));
  };

  const handleSaveRoutineSchedule = (sched: RoutineSchedule) => {
    let next = sched;
    if ((sched.assignment?.type ?? 'rotate') === 'rotate') {
      // Editor-„Nächster Einsatz" (Index in assignees) → feste Rotation verankern
      const rpSet = new Set(rpHolidayYmdList);
      const pool = getRoutinePool(sched, users);
      const nextName = (sched.assignees || [])[sched.rotationCursor ?? 0];
      const due = relevantDueDate(sched as any, localISODate(new Date()), effectiveCompletions, rpSet);
      next = {
        ...sched,
        rotationOffset: due && pool.length > 0 ? rotationOffsetFor(sched, Math.max(0, pool.indexOf(nextName)), pool.length, due, rpSet) : 0,
      };
    }
    patchSettings((prev) => {
      const list = [...(((prev.routineSchedules as any[]) || []))];
      const idx = list.findIndex((x) => x.id === next.id);
      if (idx >= 0) list[idx] = next; else list.push(next);
      return { ...prev, routineSchedules: list as any };
    });
  };
  /**
   * Ein-Klick-Übertragen (auch für Techniker): Fester Auftrag → dauerhaft neue Person.
   * Rotation → nur dieser Termin geht an die neue Person (Rotation läuft danach normal weiter).
   * Ein für den Tag schon erzeugtes Ticket wird mit umgehängt.
   */
  const handleTransferRoutine = (scheduleId: string, ymd: string, toName: string) => {
    const sched = (appSettings.routineSchedules || []).find((s) => s.id === scheduleId) as RoutineSchedule | undefined;
    if (!sched || !toName) return;
    const isFixed = sched.assignment?.type === 'fixed';
    patchSettings((prev) => ({
      ...prev,
      routineSchedules: (prev.routineSchedules || []).map((s: any) => {
        if (s.id !== scheduleId) return s;
        if (s.assignment?.type === 'fixed') {
          const assignees = (s.assignees || []).includes(toName) ? s.assignees : [...(s.assignees || []), toName];
          const overrides = { ...(s.assigneeOverrides || {}) };
          Object.keys(overrides).forEach((k) => { if (k >= ymd) delete overrides[k]; });
          return { ...s, assignment: { type: 'fixed', userName: toName }, assignees, assigneeOverrides: overrides };
        }
        // Alte Einträge (älter als 60 Tage) aufräumen, damit das Feld klein bleibt
        const cutoff = localISODate(new Date(Date.now() - 60 * 86400000));
        const overrides: Record<string, string> = {};
        Object.entries(s.assigneeOverrides || {}).forEach(([k, v]) => { if (k >= cutoff) overrides[k] = v as string; });
        overrides[ymd] = toName;
        return { ...s, assigneeOverrides: overrides };
      }) as any,
    }));
    // Schon erzeugtes Ticket (heute bzw. ab dem Termin) mitnehmen
    const [y, m, d] = ymd.split('-');
    const de = `${d}.${m}.${y}`;
    routineTickets
      .filter((t) => t.routineScheduleId === scheduleId && t.status !== Status.Abgeschlossen
        && (isFixed ? (t.entryDate || '').split('.').reverse().join('-') >= ymd : t.entryDate === de))
      .forEach((t) => { if (t.technician !== toName) void handleTicketUpdate({ ...t, technician: toName }, t); });
    addToast({ type: 'assigned', title: 'Serienauftrag übertragen', message: `${sched.title} → ${displayNameShort(toName)}${isFixed ? '' : ` (Termin ${d}.${m}.)`}` });
  };

  const handleDeleteRoutineSchedule = (id: string) => {
    patchSettings((prev) => ({
      ...prev,
      routineSchedules: (((prev.routineSchedules as any[]) || []).filter((x) => x.id !== id)) as any,
    }));
  };

  /**
   * Info-Mail bei Serienauftrag-Erledigung. Schickt – falls eine `notifyEmail` hinterlegt ist – eine
   * stille Mail, sobald der Auftrag für den Tag VOLLSTÄNDIG abgehakt ist (bei Unter-Aufgaben: alle).
   * Dedupe über `routineNotifySent` (Key `scheduleId|ymd`). Gibt die ggf. erweiterte Liste zurück
   * (oder null = nichts zu tun), damit der Aufrufer sie in DENSELBEN Firestore-Write mitpersistiert.
   * WICHTIG: außerhalb von setAppSettings-Updatern aufrufen (sonst doppelter Mailversand im StrictMode).
   */
  const ROUTINE_NOTIFY_MAX = 800;
  const maybeBuildRoutineDoneNotify = (
    base: AppSettings,
    scheduleId: string,
    ymd: string,
    completions: RoutineDayCompletion[],
    completedBy: string,
    comment?: string,
  ): string | null => {
    const schedule = (base.routineSchedules || []).find((s) => s.id === scheduleId);
    const emails = (schedule?.notifyEmail || '').trim();
    if (!schedule || !emails) return null;
    if (!routineDayStatus(schedule, ymd, completions).complete) return null;
    const key = `${scheduleId}|${ymd}`;
    const sent = base.routineNotifySent || [];
    if (sent.includes(key)) return null;
    const dateDE = ymd.split('-').reverse().join('.');
    const whereLine = [schedule.area, schedule.location].filter(Boolean).join(' · ');
    const subject = `Serienauftrag erledigt: ${schedule.title}`;
    const bodyText =
      `Der Serienauftrag „${schedule.title}" wurde am ${dateDE} vollständig erledigt.\n` +
      (whereLine ? `Bereich: ${whereLine}\n` : '') +
      `Erledigt von: ${completedBy}` +
      (comment ? `\n\nKommentar: ${comment}` : '');
    const bodyHtml =
      `<p style="margin:0;font-size:15px;line-height:1.55;color:#333;">Der Serienauftrag <strong>${escapeHtml(schedule.title)}</strong> wurde am <strong>${escapeHtml(dateDE)}</strong> vollständig erledigt.</p>` +
      (whereLine ? `<p style="margin:12px 0 0;font-size:14px;color:#444;">Bereich: ${escapeHtml(whereLine)}</p>` : '') +
      `<p style="margin:10px 0 0;font-size:14px;color:#444;">Erledigt von: ${escapeHtml(completedBy)}</p>` +
      (comment ? `<p style="margin:14px 0 0;font-size:14px;color:#333;background:#f5f5f5;padding:10px 14px;border-radius:6px;border-left:3px solid #ccc;"><strong>Kommentar:</strong><br>${escapeHtml(comment).replace(/\n/g, '<br>')}</p>` : '');
    emails
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean)
      .forEach((addr) => void sendDrkBrevoMailAsync(addr, subject, { kind: 'custom', subject, bodyHtml, bodyText }, { silent: true }));
    return key;
  };

  /** Sofort-Mail wenn Kommentar hinterlegt, aber Auftrag noch nicht vollständig abgehakt.
   *  Dedupe-Key: `scheduleId|ymd|partial` (unabhängig von vollständig-Key). */
  const maybeSendPartialWithComment = (
    base: AppSettings,
    scheduleId: string,
    ymd: string,
    completions: RoutineDayCompletion[],
    completedBy: string,
    comment: string,
  ): string | null => {
    const schedule = (base.routineSchedules || []).find((s) => s.id === scheduleId);
    const emails = (schedule?.notifyEmail || '').trim();
    if (!schedule || !emails || !comment) return null;
    if (routineDayStatus(schedule, ymd, completions).complete) return null; // vollständig → eigene Mail
    const key = `${scheduleId}|${ymd}|partial`;
    const sent = base.routineNotifySent || [];
    if (sent.includes(key)) return null;
    const dateDE = ymd.split('-').reverse().join('.');
    const whereLine = [schedule.area, schedule.location].filter(Boolean).join(' · ');
    const status = routineDayStatus(schedule, ymd, completions);
    const statusLine = (schedule as any).subtasks?.length
      ? `${status.done} von ${status.total} Punkte erledigt`
      : 'Noch nicht vollständig abgehakt';
    const subject = `Serienauftrag – Kommentar hinterlegt: ${schedule.title}`;
    const bodyText =
      `Zum Serienauftrag „${schedule.title}" (${dateDE}) wurde ein Kommentar hinterlegt.\n` +
      (whereLine ? `Bereich: ${whereLine}\n` : '') +
      `Stand: ${statusLine}\n\nKommentar von ${completedBy}: ${comment}`;
    const bodyHtml =
      `<p style="margin:0;font-size:15px;line-height:1.55;color:#333;">Zum Serienauftrag <strong>${escapeHtml(schedule.title)}</strong> (${escapeHtml(dateDE)}) wurde ein Kommentar hinterlegt.</p>` +
      (whereLine ? `<p style="margin:10px 0 0;font-size:14px;color:#444;">Bereich: ${escapeHtml(whereLine)}</p>` : '') +
      `<p style="margin:10px 0 0;font-size:14px;color:#444;">Stand: ${escapeHtml(statusLine)}</p>` +
      `<p style="margin:14px 0 0;font-size:14px;color:#333;background:#f5f5f5;padding:10px 14px;border-radius:6px;border-left:3px solid #ccc;"><strong>Kommentar von ${escapeHtml(completedBy)}:</strong><br>${escapeHtml(comment).replace(/\n/g, '<br>')}</p>`;
    emails.split(',').map((e) => e.trim()).filter(Boolean)
      .forEach((addr) => void sendDrkBrevoMailAsync(addr, subject, { kind: 'custom', subject, bodyHtml, bodyText }, { silent: true }));
    return key;
  };

  const sameDay = (scheduleId: string, ymd: string) =>
    effectiveCompletions.filter((c) => c.scheduleId === scheduleId && c.date === ymd);

  const handleRoutineDayComplete = (scheduleId: string, forDate?: string, comment?: string) => {
    if (!currentUser) return;
    const ymd = forDate || localISODate(new Date());
    const entry: RoutineDayCompletion = { scheduleId, date: ymd, completedBy: currentUser.name, completedAt: new Date().toISOString(), ...(comment ? { comment } : {}) };
    const completions = [...effectiveCompletions.filter((c) => !(c.scheduleId === scheduleId && c.date === ymd)), entry];
    const doneKey = maybeBuildRoutineDoneNotify(appSettings, scheduleId, ymd, completions, currentUser.name, comment);
    const partialKey = comment ? maybeSendPartialWithComment(appSettings, scheduleId, ymd, completions, currentUser.name, comment) : null;
    const replaced = sameDay(scheduleId, ymd).filter((c) => completionKey(c) !== completionKey(entry));
    if (replaced.length) void removeCompletions(db, replaced);
    void writeCompletions(db, [entry]).catch(reportRoutineSaveError);
    addNotifyKeys([doneKey ?? partialKey].filter(Boolean) as string[]);
  };

  const handleRoutineDayUncomplete = (scheduleId: string, forDate?: string) => {
    const ymd = forDate || localISODate(new Date());
    void removeCompletions(db, sameDay(scheduleId, ymd));
    removeNotifyKey(scheduleId, ymd);
  };

  /** Setzt/entfernt eine Erledigung für einen BELIEBIGEN Tag (Nachtragen/Korrigieren im Serien-Nachweis). */
  const handleSetRoutineCompletion = (scheduleId: string, ymd: string, completedBy: string | null) => {
    const entry: RoutineDayCompletion | null = completedBy ? { scheduleId, date: ymd, completedBy, completedAt: new Date().toISOString() } : null;
    const replaced = sameDay(scheduleId, ymd).filter((c) => !entry || completionKey(c) !== completionKey(entry));
    if (replaced.length) void removeCompletions(db, replaced);
    if (entry) void writeCompletions(db, [entry]).catch(reportRoutineSaveError);
  };

  /** Admin-Nachtrag: setzt Erledigung für einen beliebigen vergangenen Tag. Keine E-Mail.
   *  subtaskIds: welche Subtasks gesetzt werden sollen (leer = alle entfernen).
   *  Ohne subtaskIds: Ganz-Tag-Eintrag (für Aufgaben ohne Unterpunkte). */
  const handleAdminRetroSetDay = (scheduleId: string, ymd: string, completedBy: string | null, subtaskIds?: string[]) => {
    const sch = (appSettings.routineSchedules as any[]).find((s: any) => s.id === scheduleId);
    const allSubtasks: { id: string; label: string }[] = sch?.subtasks || [];
    const now = new Date().toISOString();
    let entries: RoutineDayCompletion[] = [];
    if (completedBy && !(subtaskIds !== undefined && subtaskIds.length === 0)) {
      const ids = subtaskIds !== undefined ? subtaskIds : allSubtasks.map((s) => s.id);
      entries = ids.length > 0
        ? ids.map((id) => ({ scheduleId, date: ymd, subtaskId: id, completedBy, completedAt: now }))
        : [{ scheduleId, date: ymd, completedBy, completedAt: now }];
    }
    const keep = new Set(entries.map(completionKey));
    const replaced = sameDay(scheduleId, ymd).filter((c) => !keep.has(completionKey(c)));
    if (replaced.length) void removeCompletions(db, replaced);
    if (entries.length) void writeCompletions(db, entries).catch(reportRoutineSaveError);
  };

  /** Korrigiert oder löscht einen bestehenden Erledigt-Eintrag. Audit-Trail wird gesetzt. */
  const handleCorrectCompletion = (
    scheduleId: string,
    originalDate: string,
    patch: { completedBy?: string; newDate?: string; newTime?: string; comment?: string; deleteEntry?: boolean },
  ) => {
    const originals = sameDay(scheduleId, originalDate);
    if (patch.deleteEntry) {
      void removeCompletions(db, originals);
      return;
    }
    const correctedAt = new Date().toISOString();
    const newDate = patch.newDate || originalDate;
    const updated = originals.map((c) => {
      const changes: string[] = [];
      if (patch.completedBy && patch.completedBy !== c.completedBy) changes.push(`Person: ${c.completedBy} → ${patch.completedBy}`);
      if (patch.newDate && patch.newDate !== c.date) changes.push(`Datum: ${c.date} → ${patch.newDate}`);
      if (patch.newTime) changes.push('Uhrzeit geändert');
      if (patch.comment !== undefined && patch.comment !== c.comment) changes.push('Kommentar geändert');
      let completedAt = c.completedAt;
      if (patch.newTime) {
        const [h, m] = patch.newTime.split(':').map(Number);
        const d = new Date(c.completedAt || correctedAt);
        d.setHours(h, m, 0, 0);
        completedAt = d.toISOString();
      }
      return {
        ...c,
        date: newDate,
        completedBy: patch.completedBy ?? c.completedBy,
        completedAt,
        comment: patch.comment !== undefined ? patch.comment : c.comment,
        correctedBy: currentUser.name,
        correctedAt,
        correctionNote: changes.join('; ') || 'Korrektur',
      };
    });
    const newKeys = new Set(updated.map(completionKey));
    const moved = originals.filter((c) => !newKeys.has(completionKey(c)));
    if (moved.length) void removeCompletions(db, moved);
    if (updated.length) void writeCompletions(db, updated).catch(reportRoutineSaveError);
  };

  /** Hakt eine EINZELNE Unter-Aufgabe für einen Tag ab bzw. wieder zurück (completedBy=null → entfernen). */
  const handleToggleRoutineSubtask = (scheduleId: string, ymd: string, subtaskId: string, completedBy: string | null, comment?: string) => {
    if (!completedBy) {
      void removeCompletions(db, [{ scheduleId, date: ymd, subtaskId }]);
      removeNotifyKey(scheduleId, ymd);
      return;
    }
    const entry: RoutineDayCompletion = { scheduleId, date: ymd, subtaskId, completedBy, completedAt: new Date().toISOString() };
    const completions = [...effectiveCompletions.filter((c) => completionKey(c) !== completionKey(entry)), entry];
    const doneKey = maybeBuildRoutineDoneNotify(appSettings, scheduleId, ymd, completions, completedBy, comment);
    const partialKey = comment ? maybeSendPartialWithComment(appSettings, scheduleId, ymd, completions, completedBy, comment) : null;
    void writeCompletions(db, [entry]).catch(reportRoutineSaveError);
    addNotifyKeys([doneKey ?? partialKey].filter(Boolean) as string[]);
  };

  /**
   * Kommentar zu einem Termin speichern + sofort Info-Mail (falls hinterlegt) mit erledigten/offenen Punkten.
   * Gedacht für „nicht ganz fertig geworden": der Termin gilt dann nicht als vergessen.
   */
  const handleRoutineComment = (scheduleId: string, ymd: string, comment: string) => {
    const text = comment.trim();
    const schedule = (appSettings.routineSchedules || []).find((s) => s.id === scheduleId);
    if (!currentUser || !schedule || !text) return;
    const now = new Date().toISOString();
    const dayRecs = sameDay(scheduleId, ymd);
    const toWrite: RoutineDayCompletion[] = dayRecs.length > 0
      ? dayRecs.map((c) => ({ ...c, comment: text }))
      : [{ scheduleId, date: ymd, subtaskId: ROUTINE_COMMENT_SUBTASK, completedBy: currentUser.name, completedAt: now, comment: text }];
    void writeCompletions(db, toWrite)
      .then(() => addToast({ type: 'assigned', title: 'Kommentar gespeichert', message: schedule.notifyEmail ? 'Die Info-Mail wurde verschickt.' : 'Keine Info-E-Mail hinterlegt.' }))
      .catch(reportRoutineSaveError);

    const emails = (schedule.notifyEmail || '').trim();
    if (!emails) return;
    const status = routineDayStatus(schedule, ymd, effectiveCompletions);
    const subs = schedule.subtasks || [];
    const doneLabels = subs.filter((s) => status.doneSubtaskIds.has(s.id)).map((s) => s.label);
    const openLabels = subs.filter((s) => !status.doneSubtaskIds.has(s.id)).map((s) => s.label);
    const dateDE = ymd.split('-').reverse().join('.');
    const whereLine = [schedule.area, schedule.location].filter(Boolean).join(' · ');
    const stand = subs.length > 0
      ? `${status.done} von ${status.total} Punkten erledigt`
      : status.complete ? 'Erledigt' : 'Nicht abgehakt';
    const subject = status.complete
      ? `Serienauftrag – Kommentar: ${schedule.title}`
      : `Serienauftrag nicht vollständig: ${schedule.title} (${dateDE})`;
    const list = (title: string, items: string[]) => items.length
      ? `<p style="margin:12px 0 4px;font-size:14px;color:#333;"><strong>${title}</strong></p><ul style="margin:0;padding-left:20px;font-size:14px;color:#444;">${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
      : '';
    const bodyHtml =
      `<p style="margin:0;font-size:15px;line-height:1.55;color:#333;">Zum Serienauftrag <strong>${escapeHtml(schedule.title)}</strong> vom <strong>${escapeHtml(dateDE)}</strong> wurde ein Kommentar hinterlegt.</p>` +
      (whereLine ? `<p style="margin:10px 0 0;font-size:14px;color:#444;">Bereich: ${escapeHtml(whereLine)}</p>` : '') +
      `<p style="margin:10px 0 0;font-size:14px;color:#444;">Stand: ${escapeHtml(stand)}</p>` +
      list('Noch offen:', openLabels) +
      list('Erledigt:', doneLabels) +
      `<p style="margin:14px 0 0;font-size:14px;color:#333;background:#f5f5f5;padding:10px 14px;border-radius:6px;border-left:3px solid #ccc;"><strong>Kommentar von ${escapeHtml(currentUser.name)}:</strong><br>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
    const bodyText =
      `Zum Serienauftrag „${schedule.title}" vom ${dateDE} wurde ein Kommentar hinterlegt.\n` +
      (whereLine ? `Bereich: ${whereLine}\n` : '') +
      `Stand: ${stand}\n` +
      (openLabels.length ? `\nNoch offen:\n${openLabels.map((l) => `- ${l}`).join('\n')}\n` : '') +
      (doneLabels.length ? `\nErledigt:\n${doneLabels.map((l) => `- ${l}`).join('\n')}\n` : '') +
      `\nKommentar von ${currentUser.name}: ${text}`;
    emails.split(',').map((e) => e.trim()).filter(Boolean)
      .forEach((addr) => void sendDrkBrevoMailAsync(addr, subject, { kind: 'custom', subject, bodyHtml, bodyText }, { silent: true }));
    // Merker: verhindert zusätzlich die „nicht abgehakt"-Mail am Folgetag
    addNotifyKeys([`${scheduleId}|${ymd}|partial`]);
  };

  // Nächster-Tag-Mail: Wenn ein Serienauftrag gestern fällig war, weder vollständig abgehakt
  // noch mit Kommentar versehen → Mail am nächsten Tag (einmalig pro Tag, localStorage-gesichert).
  useEffect(() => {
    if (dayAfterCheckRef.current) return;
    // Erst nach dem echten Laden aus Firestore (nicht auf dem lokalen Browser-Stand) und erst,
    // wenn die Haken im neuen Speicher liegen — sonst falsche „nicht abgehakt"-Mails.
    if (!isInitialized || !completionsMigratedAt) return;
    const schedules = appSettings.routineSchedules;
    if (!schedules || schedules.length === 0) return;
    const rpSet = new Set(rpHolidayYmdList);

    const yesterday = localISODate(new Date(Date.now() - 24 * 60 * 60 * 1000));
    dayAfterCheckRef.current = true;

    const sent = [...(appSettings.routineNotifySent || [])];
    const newKeys: string[] = [];

    for (const schedule of schedules) {
      const emails = ((schedule.notifyEmail || '') as string).trim();
      if (!schedule.enabled || !emails) continue;
      const yesterdayDate = parseYmdLocal(yesterday);
      if (!isRoutineDueOnCalendarDay(schedule as any, yesterdayDate)) continue;
      const completeKey = `${schedule.id}|${yesterday}`;
      const partialKey = `${schedule.id}|${yesterday}|partial`;
      const dayAfterKey = `${schedule.id}|${yesterday}|dayafter`;
      // Doppelt gesichert: Firestore-Key UND localStorage pro Auftrag+Datum (bleibt dauerhaft)
      const localKey = `drk_dayafter_${schedule.id}_${yesterday}`;
      if (sent.includes(completeKey) || sent.includes(partialKey) || sent.includes(dayAfterKey) || localStorage.getItem(localKey)) continue;
      if (routineDayStatus(schedule, yesterday, effectiveCompletions).complete) continue;
      localStorage.setItem(localKey, '1');

      const assigneeName = displayNameShort(getRoutineAssigneeDisplayName(schedule, getRoutinePool(schedule, users), yesterday, rpSet)) || 'Team';
      const subject = `[Serienauftrag] ${schedule.title} – Zusammenfassung (${yesterday})`;
      const bodyText = `Serienauftrag: ${schedule.title}\nStandort: ${schedule.location}\nZuständig: ${assigneeName}\nTermin: ${yesterday}\n\nDieser Auftrag wurde gestern weder vollständig abgehakt noch kommentiert.`;
      const bodyHtml = `<p><strong>Serienauftrag:</strong> ${schedule.title}<br><strong>Standort:</strong> ${schedule.location}<br><strong>Zuständig:</strong> ${assigneeName}<br><strong>Termin:</strong> ${yesterday}</p><p>Dieser Auftrag wurde gestern weder vollständig abgehakt noch kommentiert.</p>`;

      emails.split(',').map((e: string) => e.trim()).filter(Boolean).forEach((email: string) => {
        void sendDrkBrevoMailAsync(email, subject, { kind: 'custom', subject, bodyHtml, bodyText }, { silent: true });
      });

      newKeys.push(dayAfterKey);
    }

    addNotifyKeys(newKeys);
  // Ref-Guard stellt sicher: nur einmal wirklich ausgeführt
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appSettings.routineSchedules, isInitialized, completionsMigratedAt]);

/** Betriebsdaten aus dem Zwischenspeicher des Browsers entfernen (nach Abmeldung / für das Melder-Portal). */
const clearLocalDataCaches = () => {
  try {
    [LOCAL_STORAGE_KEY_TICKETS, LOCAL_STORAGE_KEY_USERS, LOCAL_STORAGE_KEY_LOCATIONS, LOCAL_STORAGE_KEY_ASSETS, LOCAL_STORAGE_KEY_PLANS,
     LOCAL_STORAGE_KEY_SETTINGS, LOCAL_STORAGE_KEY_DELETED_IDS, LOCAL_STORAGE_KEY_COMPLETED_TICKETS, LOCAL_STORAGE_KEY_ROUTINE_TICKETS, 'currentUser']
      .forEach((k) => localStorage.removeItem(k));
  } catch { /* ignore */ }
};

const stableStringify = (v: unknown): string =>
  JSON.stringify(v, (_k, val) => (val && typeof val === 'object' && !Array.isArray(val)
    ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : val));

const persistDeletedIds = () => {
  localStorage.setItem(
    LOCAL_STORAGE_KEY_DELETED_IDS,
    JSON.stringify(Array.from(deletedTicketIdsRef.current))
  );
};

const reconcileTicket = (id: string, current: Ticket | null) => {
  setTickets(prev => current && current.status !== Status.Abgeschlossen && current.origin !== 'routine'
    ? [...prev.filter(t => t.id !== id), current] : prev.filter(t => t.id !== id));
  setRoutineTickets(prev => current && current.status !== Status.Abgeschlossen && current.origin === 'routine'
    ? [...prev.filter(t => t.id !== id), current] : prev.filter(t => t.id !== id));
  setCompletedTickets(prev => current?.status === Status.Abgeschlossen
    ? [...prev.filter(t => t.id !== id), current] : prev.filter(t => t.id !== id));
  setSelectedTicket(prev => prev?.id === id ? current : prev);
};

const reportTicketSaveError = (ticket: Ticket, error: unknown, original?: Ticket) => {
  if (error instanceof TicketConflictError) reconcileTicket(ticket.id, error.current);
  console.error('Auftrag konnte nicht gespeichert werden:', error);
  addToast({ type: 'assigned', title: 'Änderung nicht gespeichert',
    message: `Ticket ${ticket.id}: ${error instanceof TicketConflictError ? error.message : 'Verbindung prüfen und erneut versuchen.'}` });
};

const saveTicketToFirebase = (ticket: Ticket, original?: Ticket) => {
  const before = original ?? tickets.find(t => t.id === ticket.id) ?? routineTickets.find(t => t.id === ticket.id);
  void persistTicket(db, ticket, 'update', before, normalizeTicket)
    .then(() => setLastSyncTime(new Date()))
    .catch(error => reportTicketSaveError(ticket, error, before));
};

const deleteTicketFromFirebase = (ticketId: string) => {
  // Layer 1: localStorage — immediate, works offline, persists across restarts
  deletedTicketIdsRef.current.add(ticketId);
  persistDeletedIds();
  // Layer 2: Firestore blocklist — cross-device sync
  void setDoc(doc(db, 'app_data', 'deleted-ticket-ids'), { value: arrayUnion(ticketId) }, { merge: true });
  // Layer 3: delete from all collections (ticket could be in any)
  void deleteDoc(doc(db, 'tickets', ticketId))
    .then(() => setLastSyncTime(new Date()))
    .catch((err) => console.error('Fehler beim Löschen des Tickets:', err));
  void deleteDoc(doc(db, 'completed_tickets', ticketId))
    .catch(() => {}); // silently ignore if not there
  void deleteDoc(doc(db, 'routine_tickets', ticketId))
    .catch(() => {}); // silently ignore if not there
};
  /** Lernt aus einer MANUELLEN Zuweisung: Schlagwörter des Tickets → gewählte Person (+1). */
  const learnFromAssignment = (ticket: Ticket, technicianName: string) => {
    const keywords = extractKeywords(`${ticket.title} ${ticket.description || ''}`);
    if (keywords.length === 0) return;
    setAppSettings(prev => {
      const learned: LearnedRouting = { ...(prev.learnedRouting || {}) };
      keywords.forEach(kw => {
        const entry = { ...(learned[kw] || {}) };
        entry[technicianName] = (entry[technicianName] || 0) + 1;
        learned[kw] = entry;
      });
      const next: AppSettings = { ...prev, learnedRouting: learned };
      void setDoc(doc(db, 'app_data', LOCAL_STORAGE_KEY_SETTINGS), { value: JSON.parse(JSON.stringify(next)), updated_at: new Date().toISOString() });
      return next;
    });
  };

  const commitTicketUpdate = async (updatedTicket: Ticket, originalTicket: Ticket) => {
    let ut: Ticket = { ...updatedTicket };
    const statusChanged = originalTicket.status !== ut.status;
    const originalDueDate = originalTicket.dueDate; // Sicherung: wird am Ende geprüft

    // Manuelle Technikerzuweisung löscht Auto-Flag
    if (ut.technician !== originalTicket.technician) {
      ut.autoAssigned = false;
      // SELBST-LERNEN: echte manuelle Zuweisung an eine Person (nicht 'N/A') → Schlagwörter merken

    }

    // --- Zuweisung an einen ABWESENDEN → Aufgabe parken („wartet auf Rückkehr") ---
    // Wird eine Aufgabe einem abwesenden Bearbeiter zugewiesen, fliegt sie in „Zurückgestellt"
    // mit Marker parkedForReturnOf. Bei dessen Rückkehr holt der Wächter sie automatisch zurück.
    // Gegenstück: wird ein bereits geparktes Ticket an eine andere/verfügbare Person umgewiesen,
    // wird es reaktiviert (Marker weg, wieder Offen).
    if (ut.status !== Status.Abgeschlossen && ut.technician !== 'N/A' && ut.technician !== originalTicket.technician) {
      const techUser = users.find((u) => u.name === ut.technician);
      const d = new Date();
      const stamp = `${d.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' })}, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`;
      if (techUser && techUser.availability.status === AvailabilityStatus.OnLeave) {
        ut.status = Status.Zurueckgestellt;
        ut.parkedForReturnOf = techUser.name;
        ut.parkedAt = d.toISOString().slice(0, 10);
        ut.notes = [
          ...(ut.notes || []),
          `GEPARKT: an abwesenden ${techUser.name} zugewiesen – wartet auf Rückkehr (${stamp}).`,
        ];
      } else if (ut.parkedForReturnOf && ut.parkedForReturnOf !== ut.technician) {
        ut.parkedForReturnOf = undefined;
        ut.parkedAt = undefined;
        if (ut.status === Status.Zurueckgestellt) ut.status = Status.Offen;
        ut.notes = [...(ut.notes || []), `REAKTIVIERT: an ${ut.technician} umgewiesen (${stamp}).`];
      }
    }

    if (ut.status === Status.Abgeschlossen && originalTicket.status !== Status.Abgeschlossen) {
      const stamp = completionStampNow();
      ut.completionDate = stamp.completionDate;
      ut.completionTime = stamp.completionTime;
    }

    // Beim Zurückstellen (z. B. direkt über das Status-Dropdown der Karte) ein
    // „Zurückgestellt seit"-Datum setzen, falls der Erinnerungs-Dialog nicht genutzt wurde.
    if (ut.status === Status.Zurueckgestellt && originalTicket.status !== Status.Zurueckgestellt && !ut.parkedAt) {
      ut.parkedAt = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    }

    let skipReactiveAutoDue = false;
    if (originalTicket.status === Status.Ueberfaellig) {
      if (ut.status === Status.Offen) {
        ut.dueDate = getFutureDateStringForUpdate(3);
        skipReactiveAutoDue = true;
      } else if (ut.status === Status.InArbeit) {
        ut.dueDate = getFutureDateStringForUpdate(2);
        skipReactiveAutoDue = true;
      }
    }

    if (ut.ticketType === 'reactive' && !skipReactiveAutoDue) {
      const w  = ut.wunschTermin?.trim() || '';
      const w0 = originalTicket.wunschTermin?.trim() || '';
      const wunschChanged = w !== w0;
      const catChanged    = ut.categoryId !== originalTicket.categoryId;

      // dueDate NUR anpassen wenn Wunschtermin oder Kategorie sich geändert hat
      if (wunschChanged) {
        ut.dueDate = w
          ? w  // neuer Wunschtermin gesetzt
          : computeReactiveDueDateWithoutWunsch(ut.entryDate, ut.categoryId, appSettings.slaMatrix); // Wunschtermin gelöscht
      } else if (catChanged) {
        ut.dueDate = computeReactiveDueDateWithoutWunsch(ut.entryDate, ut.categoryId, appSettings.slaMatrix);
      }
      // Prio-, Status-, Techniker-Änderungen o.ä. → dueDate bleibt unberührt

      if (catChanged) {
        const slaP = inferStrictestSlaPriorityForCategory(ut.categoryId, appSettings.slaMatrix);
        ut.priority = slaP ?? Priority.Niedrig;
      }
    }

    if (statusChanged && ut.status === Status.Abgeschlossen) {
      ut.is_reopened = false;
    }

    // Absoluter Sicherheitsanker: dueDate darf sich NUR ändern wenn der User
    // es selbst geändert hat, oder wunschTermin/Kategorie/Überfällig-Status sich änderte.
    const dueDateManuallyChanged = updatedTicket.dueDate !== originalTicket.dueDate;
    const dueDateRelevantChange =
      dueDateManuallyChanged ||
      (ut.wunschTermin?.trim() || '') !== (originalTicket.wunschTermin?.trim() || '') ||
      ut.categoryId !== originalTicket.categoryId ||
      (originalTicket.status === Status.Ueberfaellig && statusChanged);
    if (!dueDateRelevantChange) {
      ut.dueDate = originalDueDate;
    }

    const addedReporterNote = (ut.notes?.length || 0) > (originalTicket.notes?.length || 0)
      ? ut.notes![ut.notes!.length - 1] : null;
    const wasCompleted = originalTicket.status === Status.Abgeschlossen;
    const isNowCompleted = ut.status === Status.Abgeschlossen;

    try {
      ut = await persistTicket(db, ut, wasCompleted
        ? (isNowCompleted ? 'completed' : 'reopen')
        : (isNowCompleted ? 'complete' : 'update'), originalTicket, normalizeTicket);
      setLastSyncTime(new Date());
    } catch (error) {
      reportTicketSaveError(ut, error, originalTicket);
      return null;
    }

    if (ut.technician !== originalTicket.technician && ut.technician && ut.technician !== 'N/A') {
      learnFromAssignment(ut, ut.technician);
    }

    // E-Mails an den Melder bewusst MINIMAL halten – KEIN Versand beim Umverteilen, Statuswechsel
    // (z. B. „In Arbeit") oder Terminänderungen, sonst fluten wir. Nur noch zwei Anlässe hier:
    //  • Ticket abgeschlossen → Abschluss-Info
    //  • Mitarbeiter schreibt eine Notiz an den Melder → genau diese Nachricht
    // (Die Eingangsbestätigung läuft separat bei der Ticket-Erstellung; der interne Chat
    //  verschickt bewusst NIE eine Mail.)
    const reporterMailTo = ut.reporter_email?.trim();
    if (reporterMailTo) {
      if (statusChanged && ut.status === Status.Abgeschlossen) {
        sendDrkBrevoMail(reporterMailTo, `Ihre Meldung wurde abgeschlossen – Ticket ${ut.id}`, {
          kind: 'ticket_closed',
          ticketId: ut.id,
          title: ut.title,
        });
      } else if (addedReporterNote) {
        const latestNote = addedReporterNote;
        const isNoteFromReporter =
          latestNote.includes('(Melder am ') || latestNote.includes('Ticket durch Melder wiedereröffnet');
        if (!isNoteFromReporter) {
          sendDrkBrevoMail(reporterMailTo, `Neuigkeit zu Ihrem Ticket ${ut.id}`, {
            kind: 'staff_note',
            ticketId: ut.id,
            noteText: latestNote,
          });
        }
      }
    }

    // Interner Chat verschickt bewusst KEINE E-Mails — der Hinweis auf eine neue
    // Nachricht erscheint nur in der App (Chat-Symbol/Badge auf der Karte) und
    // verschwindet automatisch über readBy, sobald die Person das Ticket öffnet.

    if (!wasCompleted && isNowCompleted) {
      // Active → Completed
      if (!ut.closedAt) {
        ut.closedAt = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
      }
      if (ut.origin === 'routine') {
        setRoutineTickets((prev) => prev.filter((t) => t.id !== ut.id));
      } else {
        setTickets((prev) => prev.filter((t) => t.id !== ut.id));
      }
      setCompletedTickets((prev) => [ut, ...prev.filter(t => t.id !== ut.id)]);
    } else if (wasCompleted && !isNowCompleted) {
      // Reopened: Completed → Active
      setCompletedTickets((prev) => prev.filter((t) => t.id !== ut.id));
      if (ut.origin === 'routine') {
        setRoutineTickets((prev) => [ut, ...prev.filter(t => t.id !== ut.id)]);
      } else {
        setTickets((prev) => [ut, ...prev.filter(t => t.id !== ut.id)]);
      }
    } else if (wasCompleted) {
      // Update within completed
      setCompletedTickets((prev) => prev.map((t) => t.id === ut.id ? ut : t));
    } else {
      // Update within active
      if (ut.origin === 'routine') {
        setRoutineTickets((prev) => prev.map((t) => t.id === ut.id ? ut : t));
      } else {
        setTickets((prev) => prev.map((t) => t.id === ut.id ? ut : t));
      }
    }

    if (selectedTicket && selectedTicket.id === ut.id) {
      setSelectedTicket(ut);
    }
    return ut;
  };

  const handleTicketUpdate = async (updatedTicket: Ticket, expectedOriginal?: Ticket): Promise<Ticket | null> => {
    const originalTicket = expectedOriginal ?? tickets.find((t) => t.id === updatedTicket.id)
      ?? routineTickets.find((t) => t.id === updatedTicket.id)
      ?? completedTickets.find((t) => t.id === updatedTicket.id);
    if (!originalTicket) {
      // Ticket nicht im Speicher (z. B. aus Vormonat, nur per resolveTicketById geladen).
      // Wenn der Melder es wiedereröffnet hat, trotzdem korrekt umbuchen.
      if (updatedTicket.is_reopened && updatedTicket.status !== Status.Abgeschlossen) {
        return commitTicketUpdate(updatedTicket, { ...updatedTicket, status: Status.Abgeschlossen });
      }
      return null;
    }

    if (originalTicket.status === Status.Abgeschlossen && updatedTicket.status !== Status.Abgeschlossen &&
        (!originalTicket.closedAt || updatedTicket.closedAt !== originalTicket.closedAt ||
         updatedTicket.completionDate !== originalTicket.completionDate ||
         updatedTicket.completionTime !== originalTicket.completionTime ||
         updatedTicket.lifecycleRevision !== originalTicket.lifecycleRevision)) {
      reportTicketSaveError(updatedTicket, new TicketConflictError(originalTicket));
      return null;
    }

    const statusChanged = originalTicket.status !== updatedTicket.status;
    if (
      statusChanged &&
      updatedTicket.status === Status.Abgeschlossen &&
      originalTicket.status !== Status.Abgeschlossen
    ) {
      setCompleteOrderDialog({ draft: { ...updatedTicket } });
      return null;
    }

    return commitTicketUpdate(updatedTicket, originalTicket);
  };

  const handleCompleteOrderConfirm = () => {
    if (!completeOrderDialog) return;
    const draft = completeOrderDialog.draft;
    setCompleteOrderDialog(null);
    const originalTicket = tickets.find((t) => t.id === draft.id)
      ?? routineTickets.find((t) => t.id === draft.id)
      ?? completedTickets.find((t) => t.id === draft.id);
    if (!originalTicket) return;
    commitTicketUpdate(draft, originalTicket);
  };

  const handleCompleteOrderCancel = () => {
    setCompleteOrderDialog(null);
  };

  const handleCompleteOrderEnterTime = () => {
    if (!completeOrderDialog) return;
    const draft = completeOrderDialog.draft;
    const originalTicket = tickets.find((t) => t.id === draft.id)
      ?? routineTickets.find((t) => t.id === draft.id)
      ?? completedTickets.find((t) => t.id === draft.id);
    setCompleteOrderDialog(null);
    if (!originalTicket) return;
    setSelectedTicket(originalTicket);
    window.setTimeout(() => document.getElementById('ticket-work-time')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
  };

  const handleDeleteTicket = (ticketId: string) => {
    setTickets((prev) => prev.filter((t) => t.id !== ticketId));
    setRoutineTickets((prev) => prev.filter((t) => t.id !== ticketId));
    setCompletedTickets((prev) => prev.filter((t) => t.id !== ticketId));
    deleteTicketFromFirebase(ticketId);
    if (selectedTicket && selectedTicket.id === ticketId) setSelectedTicket(null);
  };

  /** Nachhol-Bestätigungen (z. B. nach Brevo-Ausfall): gleiche Vorlage wie bei Meldung erfassen. */
  const handleSendTestEmail = useCallback(async (to: string): Promise<boolean> => {
    return sendDrkBrevoMailAsync(
      to,
      '✅ DRK Serviceportal – Test-E-Mail',
      {
        kind: 'custom',
        subject: '✅ DRK Serviceportal – Test-E-Mail',
        bodyHtml: `<p>Diese Test-E-Mail wurde erfolgreich über das DRK Serviceportal versendet.</p>
<p style="color:#666;font-size:0.9em;">Absender: ticket@kv-vorderpfalz.drk.de<br>Zeitpunkt: ${new Date().toLocaleString('de-DE')}</p>`,
        bodyText: `Diese Test-E-Mail wurde erfolgreich über das DRK Serviceportal versendet.\n\nZeitpunkt: ${new Date().toLocaleString('de-DE')}`,
      },
      { silent: true }
    );
  }, []);

  const handleResendConfirmationMailsForEntryDate = useCallback(async (entryDateDE: string) => {
    const d = entryDateDE.trim();
    if (!d) {
      window.alert('Bitte ein Eingangsdatum im Format TT.MM.JJJJ angeben.');
      return { ok: 0, fail: 0 };
    }
    const list = tickets.filter((t) => t.entryDate === d && t.reporter_email?.trim());
    if (list.length === 0) {
      window.alert(`Keine Tickets mit Melder-E-Mail für das Eingangsdatum ${d}.`);
      return { ok: 0, fail: 0 };
    }
    if (
      !window.confirm(
        `${list.length} Bestätigungsmail(s) an Melder senden (Eingang ${d})?\n\n` +
          'Es wird dieselbe Vorlage wie bei „Meldung erfasst“ verwendet. Zwischen den Mails liegt eine kurze Pause (Brevo).'
      )
    ) {
      return { ok: 0, fail: 0 };
    }
    let ok = 0;
    let fail = 0;
    for (const t of list) {
      const to = t.reporter_email!.trim();
      const success = await sendDrkBrevoMailAsync(
        to,
        `Ihre Meldung wurde erfasst – Ticket ${t.id}`,
        { kind: 'ticket_created', ticketId: t.id, title: t.title },
        { silent: true }
      );
      if (success) ok += 1;
      else fail += 1;
      await new Promise((r) => setTimeout(r, 500));
    }
    window.alert(`Versand beendet: ${ok} erfolgreich, ${fail} fehlgeschlagen (von ${list.length}).`);
    return { ok, fail };
  }, [tickets]);

  /**
   * Melder-Portal (nicht angemeldet): legt nur das nackte Ticket an. Zuweisung, Priorität nach Routing-Regeln und
   * Admin-Mail übernimmt der erste angemeldete Mitarbeiter-Browser (`processPortalIntake`), weil das Portal
   * weder Benutzer noch andere Tickets noch Regeln lesen darf.
   */
  const createPortalTicket = async (data: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority }): Promise<string> => {
    const entryDateStr = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const entryTimeStr = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    const cats = portalPublic?.ticketCategories ?? [];
    const catPriority = cats.find((c) => c.id === data.categoryId)?.default_priority as Priority | undefined;
    const wunsch = data.wunschTermin ? String(data.wunschTermin).trim() : '';
    const dueDate = wunsch || reactiveDueDateAfterCalendarDaysFromEntry(entryDateStr, REACTIVE_DEFAULT_LEAD_DAYS)
      .toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const reporterEmail = typeof data.reporter_email === 'string' ? data.reporter_email.trim() : '';
    for (let attempt = 0; attempt < 30; attempt++) {
      const ticket = buildPortalTicket(data, {
        id: `${Math.floor(Math.random() * 10000) + 30000}`, entryDate: entryDateStr, entryTime: entryTimeStr,
        dueDate, priority: catPriority ?? Priority.Niedrig,
      });
      try {
        await persistTicket(db, ticket, 'create');
        if (reporterEmail) {
          void sendPortalConfirmationMail(ticket.id);
        }
        return ticket.id;
      } catch (error) {
        if (error instanceof TicketConflictError) continue; // Nummer schon vergeben → neue ziehen
        console.error('Meldung konnte nicht gespeichert werden:', error);
        return '';
      }
    }
    return '';
  };

  /** Melder: Nachricht anhängen / Ticket wiedereröffnen – nur die Felder, die die Regeln erlauben, ohne Zusatzlogik. */
  const handlePortalTicketUpdate = async (updated: Ticket, original?: Ticket): Promise<Ticket | null> => {
    if (!original) return null;
    const reopening = original.status === Status.Abgeschlossen && updated.status !== Status.Abgeschlossen;
    try {
      return await persistTicket(db, updated, reopening ? 'reopen' : 'update', original);
    } catch (error) {
      console.error('Änderung des Melders nicht gespeichert:', error);
      return null;
    }
  };

  /**
   * Mitarbeiter-Browser: übernimmt Meldungen aus dem Portal (portalIntakePending). Genau EIN Browser gewinnt die
   * Transaktion (Flag wird gelöscht) und verschickt die Admin-Mail; alle anderen sehen das Flag nicht mehr.
   */
  const processPortalIntake = async (t: Ticket): Promise<void> => {
    const text = `${t.title || ''} ${t.description || ''}`;
    const categoryId = t.categoryId || inferCategoryFromText(text, appSettings.routingRules, '');
    const category = appSettings.ticketCategories.find((c) => c.id === categoryId);
    const lower = text.toLowerCase();
    const matchedRule = appSettings.routingRules.find((r) => r.keyword.split(',').some((kw) => kw.trim() && lower.includes(kw.trim().toLowerCase())));
    const priority = matchedRule?.priority || category?.default_priority || Priority.Niedrig;
    const technician = assignTicket({ title: t.title, description: t.description }, users, tickets, appSettings.routingRules, appSettings.learnedRouting);
    const patch: Record<string, unknown> = { categoryId, priority, technician, autoAssigned: technician !== 'N/A' };
    const assignee = technician !== 'N/A' ? users.find((u) => u.name === technician) : undefined;
    if (assignee && assignee.availability.status === AvailabilityStatus.OnLeave) {
      patch.status = Status.Zurueckgestellt;
      patch.parkedForReturnOf = assignee.name;
      patch.parkedAt = new Date().toISOString().slice(0, 10);
    }
    const ref = doc(db, 'tickets', t.id);
    const claimed = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists() || snap.data().portalIntakePending !== true) return null;
      const cur = snap.data() as Ticket;
      const notes = patch.parkedForReturnOf
        ? { notes: [...(cur.notes || []), `GEPARKT: an abwesenden ${assignee!.name} zugewiesen – wartet auf Rückkehr.`] }
        : {};
      tx.update(ref, { ...patch, ...notes, portalIntakePending: deleteField() });
      return { ...cur, ...patch } as Ticket;
    });
    if (!claimed) return;
    const adminEmail = appSettings.adminNotificationEmail?.trim();
    if (adminEmail) {
      sendDrkBrevoMail(adminEmail, `Neue Meldung – Ticket ${claimed.id}: ${claimed.title}`, {
        kind: 'admin_new_ticket', ticketId: claimed.id, title: claimed.title, area: claimed.area, location: claimed.location,
        categoryName: category?.name || 'N/A', priority: String(claimed.priority), reporter: claimed.reporter,
        description: claimed.description || '', entryDate: claimed.entryDate, entryTime: claimed.entryTime,
      }, { silent: true });
    }
    if (claimed.technician === 'N/A') {
      addToast({ type: 'new-ticket', title: '⚠ Kein Bearbeiter gefunden', message: `Ticket ${claimed.id}: „${claimed.title}" – bitte Bearbeiter manuell zuweisen` });
    }
  };

  const intakeSeenRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isInitialized || authState !== 'staff' || users.length === 0) return;
    tickets.filter((t) => t.portalIntakePending === true && !intakeSeenRef.current.has(t.id)).forEach((t) => {
      intakeSeenRef.current.add(t.id);
      processPortalIntake(t).catch((err) => { console.error('Übernahme der Meldung fehlgeschlagen:', err); intakeSeenRef.current.delete(t.id); });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickets, isInitialized, authState, users]);

  // Admin: öffentliches Dokument fürs Melder-Portal aktuell halten (Name, Kategorien, Standorte, Namen fürs Anmeldeformular)
  const portalPublicRemoteRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isInitialized || authState !== 'staff' || staffProfile?.role !== Role.Admin) return;
    const next = buildPortalPublic(appSettings, locations, users);
    const json = stableStringify(next);
    if (portalPublicRemoteRef.current === json) return;
    const previous = portalPublicRemoteRef.current;
    portalPublicRemoteRef.current = json;
    void setDoc(doc(db, 'app_data', 'portal-public'), { value: JSON.parse(json), updated_at: new Date().toISOString() })
      .catch((err) => { console.error('portal-public nicht gespeichert:', err); portalPublicRemoteRef.current = previous; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInitialized, authState, staffProfile?.role, appSettings.appName, appSettings.portalSubtitle, appSettings.portalMaintenance, appSettings.ticketCategories, locations, users]);

  const handleAddNewTicket = async (newTicketData: Omit<Ticket, 'id' | 'entryDate' | 'status' | 'priority'> & { priority?: Priority }, silent = false): Promise<string> => {
    if (authStateRef.current !== 'staff') return createPortalTicket(newTicketData);
    // --- INTELLIGENT AUTOMATION LOGIC ---
    const reporterEmail =
      typeof newTicketData.reporter_email === 'string' ? newTicketData.reporter_email.trim() : '';
    /** Eingang = Kalendertag der Erfassung (gleiches Datum wie Fälligkeits-Basis ohne Wunschtermin). */
    const entryDateStr = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const entryTimeStr = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

    const isReactive = newTicketData.ticketType === 'reactive';

    // Kategorie automatisch aus Stichwörtern erkennen wenn keine angegeben
    const resolvedCategoryId = newTicketData.categoryId
      ? newTicketData.categoryId
      : inferCategoryFromText(
          `${newTicketData.title || ''} ${newTicketData.description || ''}`,
          appSettings.routingRules,
          '' // kein Fallback auf erste Kategorie — lieber keine Kategorie als falsche Prio
        );

    const category = appSettings.ticketCategories.find(c => c.id === resolvedCategoryId);

    // Priorität: Routing-Regel hat Vorrang, dann Kategorie-Default, dann App-Default
    const fullText = `${newTicketData.title || ''} ${newTicketData.description || ''}`.toLowerCase();
    const matchedRoutingRule = appSettings.routingRules.find(r =>
      r.keyword.split(',').some(kw => kw.trim() && fullText.includes(kw.trim().toLowerCase()))
    );
    const routingPriority = matchedRoutingRule?.priority || null;

    const determinedPriority = isReactive
      ? (routingPriority || category?.default_priority || Priority.Niedrig)
      : (newTicketData.priority || category?.default_priority || appSettings.defaultPriority);

    // 2. Load-Balancing Technician Assignment
    let assignedTechnician = newTicketData.technician || 'N/A';
    let wasAutoAssigned = false;

    // Alle Ticket-Typen (reactive, preventive, routine) nutzen Routing-Regeln wenn kein Techniker vorgegeben
    if (assignedTechnician === 'N/A') {
      assignedTechnician = assignTicket(
        { title: newTicketData.title, description: newTicketData.description },
        users,
        tickets,
        appSettings.routingRules,
        appSettings.learnedRouting
      );
      if (assignedTechnician !== 'N/A') wasAutoAssigned = true;
    }
    let autoCorrectionNote = '';
    let parkForReturnOf: string | undefined;

    // Wenn ein Bearbeiter manuell gewählt wurde: Zuweisung an einen Abwesenden ist erlaubt –
    // die Aufgabe wird dann direkt geparkt („wartet auf Rückkehr") statt offen liegen zu bleiben.
    if (assignedTechnician !== 'N/A') {
        const selectedTech = users.find(u => u.name === assignedTechnician);
        if (selectedTech && selectedTech.availability.status === AvailabilityStatus.OnLeave) {
            parkForReturnOf = selectedTech.name;
            autoCorrectionNote = `GEPARKT: an abwesenden ${selectedTech.name} zugewiesen – wartet auf Rückkehr.`;
        }
    } else {
        // Reaktiv + präventiv: Keyword-Routing für automatische Zuweisung nutzen.
        assignedTechnician = assignTicket(
            { title: newTicketData.title, description: newTicketData.description },
            users,
            tickets,
            appSettings.routingRules,
            appSettings.learnedRouting
        );
        if (assignedTechnician !== 'N/A') wasAutoAssigned = true;
    }

    // 3. Fälligkeit: reaktiv — mit Wunschtermin = Wunschdatum; sonst Kalender „Eingang + 5 Tage“ (z. B. 11.05. → 16.05.)
    //    oder falls die SLA-Matrix für die Kategorie eine frühere Frist liefert: das frühere Datum.
    let formattedDueDate: string;
    if (isReactive) {
      const wunsch = newTicketData.dueDate?.trim();
      if (wunsch) {
        formattedDueDate = wunsch;
      } else {
        formattedDueDate = reactiveDueDateAfterCalendarDaysFromEntry(
  entryDateStr,
  REACTIVE_DEFAULT_LEAD_DAYS
).toLocaleDateString('de-DE', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
      }
    } else if (newTicketData.origin === 'event' && newTicketData.dueDate?.trim()) {
      // Veranstaltung: Termin der Aufgabe bzw. der Veranstaltung gilt (nicht „heute + Frist", sonst zu früh überfällig)
      formattedDueDate = newTicketData.dueDate.trim();
    } else {
      const slaRule = appSettings.slaMatrix.find(
        (r) => r.categoryId === newTicketData.categoryId && r.priority === determinedPriority
      );
      const dueDate = new Date();
      if (slaRule) {
        dueDate.setHours(dueDate.getHours() + slaRule.responseTimeHours);
      } else {
        dueDate.setDate(dueDate.getDate() + (appSettings.dueDateRules[determinedPriority] || 7));
      }
      formattedDueDate = dueDate.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    }

    const sanitizedTicketData = Object.fromEntries(
      Object.entries(newTicketData).filter(([key, v]) => {
        if (v === undefined) return false;
        if (isReactive && key === 'priority') return false;
        return true;
      })
    );

    const newTicket: Ticket = {
      ...(sanitizedTicketData as Omit<Ticket, 'id' | 'entryDate' | 'status'>),
      id: `${Math.floor(Math.random() * 10000) + 30000}`,
      entryDate: entryDateStr,
      entryTime: entryTimeStr,
      status: parkForReturnOf ? Status.Zurueckgestellt : Status.Offen,
      priority: determinedPriority,
      technician: assignedTechnician,
      categoryId: resolvedCategoryId,
      dueDate: formattedDueDate,
      notes: autoCorrectionNote ? [...(newTicketData.notes || []), autoCorrectionNote] : (newTicketData.notes || []),
      hasNewNoteFromReporter: false,
      is_emergency: false,
      autoAssigned: wasAutoAssigned,
      isNew: true,
      ...(parkForReturnOf ? { parkedForReturnOf: parkForReturnOf, parkedAt: new Date().toISOString().slice(0, 10) } : {}),
    };
    if (reporterEmail) {
      newTicket.reporter_email = reporterEmail;
    } else {
      delete (newTicket as Partial<Ticket>).reporter_email;
    }

    // Reserve a free number across all three collections, including archived tickets.
    // Old random IDs could reuse a completed ticket's number.
    let created = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        await persistTicket(db, newTicket, 'create');
        created = true;
        break;
      } catch (error) {
        if (error instanceof TicketConflictError) {
          newTicket.id = `${Math.floor(Math.random() * 10000) + 30000}`;
          continue;
        }
        reportTicketSaveError(newTicket, error);
        return '';
      }
    }
    if (!created) {
      addToast({ type: 'assigned', title: 'Auftrag nicht gespeichert', message: 'Keine freie Ticketnummer gefunden. Bitte erneut versuchen.' });
      return '';
    }

    if (newTicket.origin === 'routine') {
      setRoutineTickets((prevRoutine) => [newTicket, ...prevRoutine.filter(t => t.id !== newTicket.id)]);
    } else {
      setTickets((prevTickets) => [newTicket, ...prevTickets.filter(t => t.id !== newTicket.id)]);
    }

    if (reporterEmail) {
      sendDrkBrevoMail(reporterEmail, `Ihre Meldung wurde erfasst – Ticket ${newTicket.id}`, {
        kind: 'ticket_created',
        ticketId: newTicket.id,
        title: newTicket.title,
      });
    }

    const adminEmail = appSettings.adminNotificationEmail?.trim();
    if (adminEmail) {
      const categoryName = appSettings.ticketCategories.find(c => c.id === newTicket.categoryId)?.name || 'N/A';
      sendDrkBrevoMail(
        adminEmail,
        `Neue Meldung – Ticket ${newTicket.id}: ${newTicket.title}`,
        {
          kind: 'admin_new_ticket',
          ticketId: newTicket.id,
          title: newTicket.title,
          area: newTicket.area,
          location: newTicket.location,
          categoryName,
          priority: String(newTicket.priority),
          reporter: newTicket.reporter,
          description: newTicket.description || '',
          entryDate: newTicket.entryDate,
          entryTime: newTicket.entryTime,
        },
        { silent: true }
      );
    }

    if (!silent) setIsModalOpen(false);

    // Hinweis wenn kein Bearbeiter automatisch zugewiesen werden konnte
    if (!silent && newTicket.technician === 'N/A') {
      addToast({
        type: 'new-ticket',
        title: '⚠ Kein Bearbeiter gefunden',
        message: `Ticket ${newTicket.id}: „${newTicket.title}" – bitte Bearbeiter manuell zuweisen`,
      });
    }

    return newTicket.id;
  };
  
  // ── Veranstaltungen ──────────────────────────────────────────────────────────

  const handleSaveEvent = async (event: DrkEvent) => {
    const updatedTasks: EventTask[] = [];
    for (let task of event.tasks) {
      if (task.ticketId) {
        // Ticket existiert bereits → Titel + Checkliste synchronisieren
        const ticketRef = doc(db, 'tickets', String(task.ticketId));
        const updatedTitle = task.label && task.label !== task.assignee
          ? `[${event.title}] ${task.label}`
          : `[${event.title}]`;
        void updateDoc(ticketRef, { title: updatedTitle, eventChecklistItems: task.items ?? [] });
        updatedTasks.push(task);
        continue;
      }

      if (task.assignee === 'N/A') { updatedTasks.push(task); continue; }
      if (!task.label.trim()) task = { ...task, label: task.assignee };

      const dueDateDE = task.dueDate
        ? task.dueDate.split('-').reverse().join('.')
        : event.date.split('-').reverse().join('.');

      const ticketId = await handleAddNewTicket({
        ticketType: 'preventive',
        origin: 'event',
        eventId: event.id,
        eventTaskId: task.id,
        title: task.label && task.label !== task.assignee ? `[${event.title}] ${task.label}` : `[${event.title}]`,
        area: event.location || 'Veranstaltung',
        location: event.location || '',
        reporter: 'System',
        reporter_email: '',
        dueDate: dueDateDE,
        technician: task.assignee,
        description: task.description || '',
        notes: [],
        ...(task.items && task.items.length > 0 ? { eventChecklistDone: [] } : {}),
      } as any, true);

      if (!ticketId) return;

      // Checklisten-Punkte nachträglich auf das Ticket speichern
      if (task.items && task.items.length > 0 && ticketId) {
        const ticketRef = doc(db, 'tickets', String(ticketId));
        void updateDoc(ticketRef, { eventChecklistItems: task.items, eventChecklistDone: [] });
      }

      updatedTasks.push({ ...task, ticketId });
    }

    const savedEvent: DrkEvent = { ...event, tasks: updatedTasks };
    void setDoc(doc(db, 'events', savedEvent.id), JSON.parse(JSON.stringify(savedEvent)));

    // Eingangsbestätigung an Melder – nur beim erstmaligen Anlegen (keine ticketIds vorher)
    const isNewEvent = event.tasks.every(t => !t.ticketId);
    if (isNewEvent && event.reporterEmail) {
      const dateParts = event.date.split('-');
      const dateDE = `${dateParts[2]}.${dateParts[1]}.${dateParts[0]}`;
      const taskLines = updatedTasks
        .filter(t => t.assignee !== 'N/A')
        .map(t => `• ${t.label !== t.assignee ? t.label + ' (' + t.assignee + ')' : t.assignee}`)
        .join('\n');
      const timeStr = event.time ? ` · ${event.time}${event.timeTo ? `–${event.timeTo}` : ''} Uhr` : '';
      sendDrkBrevoMail(
        event.reporterEmail,
        `Veranstaltung aufgenommen: ${event.title} am ${dateDE}`,
        {
          kind: 'custom',
          subject: `Veranstaltung aufgenommen: ${event.title} am ${dateDE}`,
          bodyText: `Ihre Veranstaltung wurde aufgenommen.\n\nVeranstaltung: ${event.title}\nDatum: ${dateDE}${timeStr}\nOrt: ${event.location || '–'}\n\nEingeplante Aufgaben:\n${taskLines || '–'}\n\nWir melden uns, sobald alles erledigt ist.`,
          bodyHtml: `<p>Ihre Veranstaltung wurde aufgenommen.</p><table style="border-collapse:collapse;width:100%;margin:12px 0"><tr><td style="padding:4px 8px;font-weight:600;color:#555">Veranstaltung</td><td style="padding:4px 8px">${escapeHtml(event.title)}</td></tr><tr><td style="padding:4px 8px;font-weight:600;color:#555">Datum</td><td style="padding:4px 8px">${dateDE}${escapeHtml(timeStr)}</td></tr><tr><td style="padding:4px 8px;font-weight:600;color:#555">Ort</td><td style="padding:4px 8px">${escapeHtml(event.location || '–')}</td></tr></table><p style="font-weight:600;margin-top:16px">Eingeplante Aufgaben:</p><ul style="margin:4px 0;padding-left:20px">${updatedTasks.filter(t => t.assignee !== 'N/A').map(t => `<li>${escapeHtml(t.label !== t.assignee ? t.label + ' (' + t.assignee + ')' : t.assignee)}</li>`).join('')}</ul><p style="margin-top:16px;color:#555">Wir melden uns, sobald alles erledigt ist.</p>`,
        },
        { silent: true }
      );
    }
  };

  const handleDeleteEvent = (id: string) => {
    // Soft-Delete: Veranstaltung wird archiviert, nicht gelöscht
    const ev = drkEvents.find(e => e.id === id);
    if (!ev) return;
    void setDoc(doc(db, 'events', id), { ...ev, archivedAt: new Date().toISOString() });
  };

  const handleHardDeleteEvent = (id: string) => {
    void deleteDoc(doc(db, 'events', id));
  };

  const handleUnarchiveEvent = (id: string) => {
    const ev = drkEvents.find(e => e.id === id);
    if (!ev) return;
    const { archivedAt: _, ...rest } = ev;
    void setDoc(doc(db, 'events', id), rest);
  };

  // FIX: Implement bulk action handlers to replace placeholder functions and resolve prop type errors.
  const handleBulkUpdate = (property: keyof Ticket, value: any) => {
    if (property === 'status' && value === Status.Abgeschlossen) {
      const n = selectedTicketIds.length;
      if (n === 0) return;
      const selectedForCompletion = [...tickets, ...routineTickets].filter(t => selectedTicketIds.includes(t.id));
      const withoutWorkTime = selectedForCompletion.filter(t => (t.workTimeEntries || []).reduce((sum, entry) => sum + entry.minutes, 0) === 0).length;
      const confirmationText = withoutWorkTime > 0
        ? `${withoutWorkTime} von ${n} ausgewählten Aufträgen haben noch keine Arbeitszeit. Trotzdem alle abschließen?`
        : `Alle ${n} ausgewählten Aufträge wirklich abschließen?`;
      if (!window.confirm(confirmationText)) {
        return;
      }
    }

    const selected = [...tickets, ...routineTickets].filter(t => selectedTicketIds.includes(t.id));
    selected.forEach(ticket => { void commitTicketUpdate({ ...ticket, [property]: value }, ticket); });
    setSelectedTicketIds([]);
  };

  const handleBulkDelete = () => {
    if (window.confirm(`Sind Sie sicher, dass Sie ${selectedTicketIds.length} Tickets endgültig löschen möchten? Dieser Vorgang kann nicht rückgängig gemacht werden.`)) {
      selectedTicketIds.forEach((id) => deleteTicketFromFirebase(id));
      setTickets((prev) => prev.filter((t) => !selectedTicketIds.includes(t.id)));
      setRoutineTickets((prev) => prev.filter((t) => !selectedTicketIds.includes(t.id)));
      setCompletedTickets((prev) => prev.filter((t) => !selectedTicketIds.includes(t.id)));
      setSelectedTicketIds([]);
    }
  };

  const activeLocations = useMemo(() => locations.filter(a => a.isActive), [locations]);
  const activeTechnicians = useMemo(() => {
    const list = Array.isArray(users) ? users : MOCK_USERS;
    return list
      .filter(
        (u) => u.isActive && (u.role === Role.Technician || u.role === Role.Housekeeping)
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  }, [users]);

  const handleOpenEventTicket = useCallback(async (ticketId: string) => {
    const loaded = [...tickets, ...routineTickets, ...completedTickets].find(ticket => ticket.id === ticketId);
    if (loaded) {
      setSelectedTicket(loaded);
      return;
    }
    try {
      for (const collectionName of ['tickets', 'routine_tickets', 'completed_tickets']) {
        const snapshot = await getDoc(doc(db, collectionName, ticketId));
        if (snapshot.exists()) {
          setSelectedTicket(normalizeTicket(snapshot.data() as Ticket));
          return;
        }
      }
      addToast({ type: 'error', title: 'Auftrag nicht gefunden', message: 'Dieser Veranstaltungsauftrag ist nicht mehr verfügbar.' });
    } catch (error) {
      console.error('open event ticket error:', error);
      addToast({ type: 'error', title: 'Auftrag konnte nicht geöffnet werden', message: 'Bitte später erneut versuchen.' });
    }
  }, [tickets, routineTickets, completedTickets]);

  /** Gleiche Grundmenge wie die Haupttabelle der Listenansicht: keine Serienaufträge (origin routine). */
  const listenBenchTickets = useMemo(() => {
    return [...tickets, ...routineTickets, ...completedTickets].filter((ticket) => {
      if (currentUser?.role && isServiceTeamRole(currentUser.role) && !isTicketParticipant(ticket, currentUser.name)) {
        return false;
      }
      if (ticket.origin === 'routine') return false;
      return true;
    });
  }, [tickets, routineTickets, completedTickets, currentUser]);

  /** Zurückgestellte Tickets mit fälliger Erinnerung (parkReminderNextDate <= heute) */
  const dueParkedTickets = useMemo(() => {
    const todayStr = new Date().toISOString().split('T')[0];
    return [...tickets, ...routineTickets].filter(
      t => t.status === Status.Zurueckgestellt && t.parkReminderNextDate && t.parkReminderNextDate <= todayStr
    );
  }, [tickets, routineTickets]);

  // Banner für vergessene Serienaufträge — nur ab Montag 16.06.2026
  const ROUTINE_WARN_START = '2026-06-16';
  const handleAcknowledgeMissedRoutine = (scheduleId: string, entryIso: string) => {
    if (currentUser?.role !== Role.Admin) return;
    const key = `${scheduleId}|${entryIso}`;
    patchSettings((prev) => {
      const existing = prev.acknowledgedMissedRoutines || [];
      return existing.includes(key) ? prev : { ...prev, acknowledgedMissedRoutines: [...existing, key] };
    });
  };

  // Einmalig: alte Haken aus dem Einstellungs-Dokument in den neuen Speicher übertragen.
  // 14 Tage lang werden zusätzlich Haken übernommen, die alte (noch nicht neu geladene) Geräte setzen.
  const completionsMigrationRunning = useRef(false);
  useEffect(() => {
    if (!isInitialized || completionsMigratedAt === undefined || completionsMigrationRunning.current) return;
    const legacy = appSettings.routineDayCompletions || [];
    let candidates = legacy;
    if (completionsMigratedAt) {
      if (Date.now() > new Date(completionsMigratedAt).getTime() + 14 * 86400000) return;
      candidates = legacy.filter((c) => (c.completedAt || '') > completionsMigratedAt);
    }
    const have = new Set(routineCompletions.map(completionKey));
    const missing = candidates.filter((c) => c && c.scheduleId && c.date && !have.has(completionKey(c)));
    if (missing.length === 0 && completionsMigratedAt) return;
    completionsMigrationRunning.current = true;
    void (async () => {
      try {
        if (missing.length) await writeCompletions(db, missing);
        if (!completionsMigratedAt) {
          await setDoc(doc(db, 'app_data', ROUTINE_COMPLETIONS_MIGRATION_DOC), { value: { migratedAt: new Date().toISOString() }, updated_at: new Date().toISOString() });
        }
      } catch (err) {
        console.error('Übertragung der Serienauftrag-Haken fehlgeschlagen:', err);
      } finally {
        completionsMigrationRunning.current = false;
      }
    })();
  }, [isInitialized, completionsMigratedAt, appSettings.routineDayCompletions, routineCompletions]);

  // Einmalig je Auftrag: feste Rotation verankern. Die Person des jüngsten erzeugten Tickets bleibt
  // für ihren Termin zuständig, alle weiteren Termine folgen der Reihenfolge im Editor.
  useEffect(() => {
    if (!isInitialized) return;
    const pending = (appSettings.routineSchedules || []).filter(
      (s) => (s.assignment?.type ?? 'rotate') === 'rotate' && s.rotationOffset === undefined,
    );
    if (pending.length === 0) return;
    const rpSet = new Set(rpHolidayYmdList);
    const todayYmd = localISODate(new Date());
    const offsets: Record<string, number> = {};
    pending.forEach((s) => {
      const pool = getRoutinePool(s, users);
      if (pool.length === 0) { offsets[s.id] = 0; return; }
      const latest = routineTickets
        .filter((t) => t.routineScheduleId === s.id && pool.includes(t.technician))
        .map((t) => ({ t, iso: germanDateToIso(t.entryDate) }))
        .filter((x): x is { t: Ticket; iso: string } => !!x.iso)
        .sort((a, b) => (a.iso < b.iso ? 1 : -1))[0];
      if (latest) {
        offsets[s.id] = rotationOffsetFor(s, pool.indexOf(latest.t.technician), pool.length, latest.iso, rpSet);
        return;
      }
      const due = relevantDueDate(s as any, todayYmd, [], rpSet);
      const cursor = Math.max(0, Number(s.rotationCursor || 0)) % pool.length;
      offsets[s.id] = due ? rotationOffsetFor(s, cursor, pool.length, due, rpSet) : 0;
    });
    patchSettings((st) => ({
      ...st,
      routineSchedules: (st.routineSchedules || []).map((s) =>
        s.id in offsets && s.rotationOffset === undefined ? { ...s, rotationOffset: offsets[s.id] } : s,
      ) as any,
    }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInitialized, appSettings.routineSchedules, users, routineTickets, rpHolidayYmdList]);

  /** Vergessene Serienaufträge – gleiche Regel wie in der Serienaufträge-Liste (getMissedDueDate). */
  const missedRoutines = useMemo(() => {
    if (!isInitialized || completionsMigratedAt === undefined) return [];
    const ack = new Set(appSettings.acknowledgedMissedRoutines || []);
    const rpSet = new Set(rpHolidayYmdList);
    const todayYmd = localISODate(new Date());
    return (appSettings.routineSchedules || [])
      .map((schedule) => {
        const ymd = getMissedDueDate(schedule as any, todayYmd, effectiveCompletions, rpSet, ack, ROUTINE_WARN_START);
        if (!ymd) return null;
        const assignee = getRoutineAssigneeDisplayName(schedule, getRoutinePool(schedule, users), ymd, rpSet);
        return { schedule, ymd, assignee };
      })
      .filter((x): x is { schedule: RoutineSchedule; ymd: string; assignee: string } => x !== null)
      .sort((a, b) => (a.ymd < b.ymd ? -1 : 1));
  }, [isInitialized, completionsMigratedAt, appSettings.routineSchedules, appSettings.acknowledgedMissedRoutines, effectiveCompletions, rpHolidayYmdList, users]);

  const filteredTickets = useMemo(() => {
    const source = currentView === 'erledigt' ? completedTickets : [...tickets, ...routineTickets];
    return source.filter(ticket => {
        // Role-based pre-filtering: Service-Team should only see tickets assigned to them.
        if (currentUser?.role && isServiceTeamRole(currentUser.role) && !isTicketParticipant(ticket, currentUser.name)) {
            return false;
        }

        const searchLower = filters.search.toLowerCase();
        if (filters.search && !ticket.title.toLowerCase().includes(searchLower) && !ticket.id.toLowerCase().includes(searchLower) && !ticket.area.toLowerCase().includes(searchLower) && !ticket.reporter.toLowerCase().includes(searchLower)) return false;

        if (filters.area !== 'Alle' && ticket.area !== filters.area) return false;

        if (
          filters.technician !== 'Alle' &&
          !isTicketParticipant(ticket, filters.technician)
        ) {
          return false;
        }

        if (filters.priority !== 'Alle' && ticket.priority !== filters.priority) return false;
        if (filters.reporter && filters.reporter !== 'Alle' && ticket.reporter !== filters.reporter) return false;
        if (filters.origin === 'event' && ticket.origin !== 'event') return false;
        if (filters.origin === 'manual' && (ticket.origin === 'event' || ticket.origin === 'routine')) return false;

        if (currentView === 'erledigt') {
          if (filters.status !== 'Alle' && ticket.status !== filters.status) return false;
        }

        if (currentView !== 'erledigt') {
          // Serienaufträge nicht im Kanban (nur in Listenansicht anzeigen)
          if ((currentView === 'dashboard' || currentView === 'tech-dashboard') && ticket.origin === 'routine') {
              return false;
          }

          // Zurückgestellte Tickets nicht in regulären Ansichten anzeigen
          if (currentView !== 'zurueckgestellt' && ticket.status === Status.Zurueckgestellt) return false;

          if ((currentView === 'tickets' || currentView === 'dashboard' || currentView === 'tech-dashboard') && filters.status !== 'Alle' && ticket.status !== filters.status) return false;
        }

        return true;
    });
  }, [tickets, routineTickets, completedTickets, filters, currentView, currentUser]);

    const handleExportCSV = () => {
        if (filteredTickets.length === 0) {
            alert("Keine Tickets zum Exportieren vorhanden.");
            return;
        }
        const headers = ["ID", "Titel", "Standort", "Raum / Bereich", "Gemeldet von", "Eingang", "Fällig bis", "Status", "Bearbeiter", "Priorität", "Abgeschlossen am", "Abgeschlossen (Uhrzeit)"];
        const escapeCsv = (str: string | undefined) => {
            if (!str) return '""';
            const escaped = str.replace(/"/g, '""');
            return `"${escaped}"`;
        };
        const rows = filteredTickets.map(t => [
            escapeCsv(t.id), escapeCsv(t.title), escapeCsv(t.area), escapeCsv(t.location),
            escapeCsv(t.reporter), escapeCsv(t.entryDate), escapeCsv(t.dueDate),
            escapeCsv(t.status), escapeCsv(t.technician), escapeCsv(t.priority),
            escapeCsv(t.completionDate), escapeCsv(t.completionTime)
        ].join(','));
        const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows].join("\n");
        const encodedUri = encodeURI(csvContent);
        const link = document.createElement("a");
        link.setAttribute("href", encodedUri);
        link.setAttribute("download", `tickets_${currentView}_${new Date().toISOString().split('T')[0]}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    };
    
    const handleExportPDF = () => {
        if (filteredTickets.length === 0) {
            alert("Keine Tickets zum Exportieren vorhanden.");
            return;
        }
        const doc = new jsPDF();
        const title = currentView === 'erledigt' ? 'Abgeschlossene Tickets' : 'Aktuelle Ticketliste';
        const date = new Date().toLocaleDateString('de-DE');

        doc.setFontSize(18);
        doc.text(title, 14, 22);
        doc.setFontSize(11);
        doc.setTextColor(100);
        doc.text(`Exportiert am: ${date} | Standort: ${filters.area}, Bearbeiter: ${filters.technician}`, 14, 30);

        const head = [['ID', 'Priorität', 'Titel', 'Standort / Raum', 'Fällig', 'Bearbeiter']];
        const body = filteredTickets.map(t => [
            t.id,
            t.priority,
            t.title,
            `${t.area} (${t.location})`,
            t.dueDate,
            t.technician
        ]);

        autoTable(doc, {
            startY: 35,
            head: head,
            body: body,
            theme: 'striped',
            headStyles: { fillColor: [33, 37, 41], textColor: 255, fontStyle: 'bold' },
            willDrawCell: (data) => {
                const ticket = filteredTickets[data.row.index];
                if (ticket && (ticket.priority === Priority.Hoch || ticket.status === Status.Ueberfaellig || ticket.is_emergency)) {
                    doc.setFillColor(255, 235, 238); // light red for high priority rows
                }
            },
        });

        const fileName = `tickets_${currentView}_${new Date().toISOString().split('T')[0]}.pdf`;
        doc.save(fileName);
    };

  const ticketsForUser = useMemo(() => {
    const allActive = [...tickets, ...routineTickets];
    if (!currentUser) return allActive;
    if (isServiceTeamRole(currentUser.role)) {
      return allActive.filter((t) => isTicketParticipant(t, currentUser.name));
    }
    return allActive;
  }, [tickets, routineTickets, currentUser]);

  const newMeldungenCount = useMemo(() => {
    // „Wartet auf Bearbeiter-Zuweisung" = nur Tickets OHNE Bearbeiter. Auch ein wiedereröffnetes
    // (is_reopened) Ticket zählt NUR, wenn es niemandem zugewiesen ist — ist es bereits zugewiesen
    // (z. B. an Torsten), wartet es nicht auf Zuweisung und darf den Banner nicht auslösen.
    return tickets.filter(t => {
      const unassigned = t.technician === 'N/A' || !t.technician;
      return unassigned && (t.status === Status.Offen || t.is_reopened);
    }).length;
  }, [tickets]);

  // Speist die Benachrichtigungs-Glocke (MessageInbox): Tickets mit neuer Melder-Nachricht bzw.
  // neuem internen Chat (ungelesen für die angemeldete Person). Admin sieht ALLE aktiven Tickets;
  // Techniker/Hauswirtschaft sehen NUR ihre eigenen (an sie zugewiesenen) Tickets.
  const messageActivityTickets = useMemo(() => {
    const me = currentUser?.name ?? null;
    const isAdmin = currentUser?.role === Role.Admin;
    const active = [...tickets, ...routineTickets].filter(t =>
      t.status !== Status.Abgeschlossen && t.origin !== 'routine' &&
      (isAdmin || isTicketParticipant(t, me))
    );
    const map = new Map<string, { ticket: Ticket; reporter: boolean; chat: boolean }>();
    active.forEach(t => {
      const reporter = hasUnreadReporterNote(t, currentUser?.name ?? null);
      const chat = getStaffChatState(t, currentUser?.name ?? null) === 'unread';
      if (reporter || chat) map.set(t.id, { ticket: t, reporter, chat });
    });
    return Array.from(map.values());
  }, [tickets, routineTickets, currentUser]);
  // messageActivityTickets speist die Benachrichtigungs-Glocke (MessageInbox) oben in der
  // Filterleiste: eine anklickbare Liste aller Tickets mit neuer Aktivität (Chat/Melder),
  // inkl. zurückgestellter (mit „zurückgestellt"-Etikett). Klick öffnet das Ticket direkt.
  // Das frühere Chat-Signal am Sidebar-Menüpunkt „Zurückgestellt" entfällt damit bewusst –
  // der Menüpunkt zeigt nur noch die reine Anzahl zurückgestellter Tickets.

  const techOffeneCount = useMemo(() => {
    if (!currentUser || !isServiceTeamRole(currentUser.role)) return 0;
    return ticketsForUser.filter(t => t.status === Status.Offen && t.origin !== 'routine').length;
  }, [ticketsForUser, currentUser]);

  /** Eigene überfällige Aufträge (nur Techniker/Hauswirtschaft), älteste zuerst. Serienaufträge haben ihre eigene Warnung. */
  const myOverdue = useMemo(() => {
    if (!currentUser || !isServiceTeamRole(currentUser.role)) return [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return ticketsForUser
      .filter(t => t.status === Status.Ueberfaellig && t.origin !== 'routine')
      .map(ticket => ({ ticket, days: Math.round((today.getTime() - (parseGermanDate(ticket.dueDate)?.getTime() ?? today.getTime())) / 86400000) }))
      .filter(x => x.days > 0)
      .sort((a, b) => b.days - a.days);
  }, [ticketsForUser, currentUser]);

  // Suche in abgeschlossenen Tickets (Hinweis-Banner)
  const completedSearchCount = useMemo(() => {
    if (!filters.search || currentView === 'erledigt') return 0;
    const s = filters.search.toLowerCase();
    return completedTickets.filter(t =>
      t.title?.toLowerCase().includes(s) ||
      t.id?.toLowerCase().includes(s) ||
      t.reporter?.toLowerCase().includes(s) ||
      t.area?.toLowerCase().includes(s)
    ).length;
  }, [filters.search, completedTickets, currentView]);

  const listStatusCounts = useMemo(() => {
    const main = filteredTickets.filter(t => t.origin !== 'routine');
    return {
      offen: main.filter(t => t.status === Status.Offen).length,
      inArbeit: main.filter(t => t.status === Status.InArbeit).length,
      ueberfaellig: main.filter(t => t.status === Status.Ueberfaellig).length,
    };
  }, [filteredTickets]);

  useEffect(() => {
    document.title = newMeldungenCount > 0
      ? `(${newMeldungenCount})`
      : 'DRK Serviceportal';
  }, [newMeldungenCount]);

  // Browser-Benachrichtigungs-Berechtigung beim Login anfordern
  useEffect(() => {
    if (currentUser && 'Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  }, [currentUser?.id]);

  // In-App-Toasts + Browser-Benachrichtigungen: neue Tickets (Admin) + neue Zuweisung (Techniker)
  const prevTicketsRef = useRef<Ticket[] | null>(null);
  useEffect(() => {
    if (!currentUser) { prevTicketsRef.current = null; return; }
    if (prevTicketsRef.current === null) { prevTicketsRef.current = tickets; return; }
    const prev = prevTicketsRef.current;
    prevTicketsRef.current = tickets;
    const prevIds = new Set(prev.map(t => t.id));
    if (currentUser.role === Role.Admin) {
      tickets
        .filter(t => !prevIds.has(t.id) && t.status !== Status.Abgeschlossen)
        .forEach(t => {
          const assignee = t.technician && t.technician !== 'N/A' ? ` · Zugewiesen: ${displayNameShort(t.technician)}` : ' · Noch nicht zugewiesen';
          const msg = `${t.id}: ${t.title} · ${t.area}${assignee}`;
          addToast({ type: 'new-ticket', title: '🔔 Neue Meldung eingegangen', message: msg });
          if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('Neue Meldung', { body: msg, icon: '/favicon.ico' });
          }
        });
    }
    if (isServiceTeamRole(currentUser.role)) {
      tickets.forEach(t => {
        const p = prev.find(x => x.id === t.id);
        if (p && !isTicketParticipant(p, currentUser.name) && isTicketParticipant(t, currentUser.name)) {
          addToast({ type: 'assigned', title: 'Ticket zugewiesen', message: `Ticket ${t.id}: ${t.title}` });
          if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('Ticket zugewiesen', { body: `Ticket ${t.id}: ${t.title}`, icon: '/favicon.ico' });
          }
        }
      });
    }
    // Neue interne Staff-Nachricht erkennen
    const allActive = [...tickets, ...routineTickets];
    const allPrev = prev;
    allActive.forEach(t => {
      const p = allPrev.find(x => x.id === t.id);
      if (!p) return;
      const prevCount = (p.staffMessages || []).length;
      const newCount = (t.staffMessages || []).length;
      if (newCount <= prevCount) return;
      const lastMsg = t.staffMessages![newCount - 1];
      if (lastMsg.author === currentUser.name) return; // eigene Nachricht
      const msg = `Ticket ${t.id}: ${t.title} – von ${displayNameShort(lastMsg.author)}`;
      addToast({ type: 'assigned', title: '💬 Neue interne Nachricht', message: msg });
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('💬 Neue interne Nachricht', { body: msg, icon: '/favicon.ico' });
      }
    });
  }, [tickets, routineTickets, currentUser]);

  const allTechnicianNames = useMemo(
    () => [
      'N/A',
      ...users
        .filter(u => u.role === Role.Technician || u.role === Role.Housekeeping)
        .map(t => t.name)
        .sort((a, b) => a.localeCompare(b, 'de')),
    ],
    [users]
  );
  
  const reporterOptions = useMemo(() => {
    const all = [...tickets, ...routineTickets, ...completedTickets];
    const names = Array.from(new Set(all.map(t => t.reporter).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'de'));
    return ['Alle', ...names];
  }, [tickets, routineTickets, completedTickets]);

  const locationOptionsWithCounts = useMemo(() => {
    const ticketsForCounts = currentView === 'erledigt' ? completedTickets : [...tickets, ...routineTickets];
    const counts = ticketsForCounts.reduce((acc, ticket) => {
        acc[ticket.area] = (acc[ticket.area] || 0) + 1;
        return acc;
    }, {} as Record<string, number>);
    const result = activeLocations.map(loc => ({ name: loc.name, count: counts[loc.name] || 0 }));
    return [{ name: 'Alle', count: ticketsForCounts.length }, ...result];
  }, [tickets, routineTickets, completedTickets, activeLocations, currentView]);

  const changeView = (view: string) => {
    if (['dashboard', 'reports', 'techniker', 'settings'].includes(view) && currentUser?.role !== Role.Admin) {
      alert('Keine Berechtigung, auf diese Seite zuzugreifen.');
      return;
    }
    setFilters(prev => ({ ...prev, status: 'Alle', search: '' }));
    setGroupBy('none');
    setSelectedTicketIds([]);
    setCurrentView(view);
    if (window.innerWidth < 768) setSidebarCollapsed(true);
  };
  
  const handleUserUpdated = (user: User) => {
      console.log("handleUserUpdated called for:", user.name);
      
      const status = user.availability?.status;
      const isAbsent = status === AvailabilityStatus.OnLeave;
      
      if (isAbsent) {
          // Diagnostic collection
          // Zentrale Regel: NIE Abgeschlossen/Zurückgestellt automatisch umverteilen
          const userTickets = tickets.filter(t => t.technician === user.name && canRedistribute(t));
          
          if (userTickets.length === 0) {
              alert(`Info: Bearbeiter ${displayNameShort(user.name)} hat aktuell keine offenen Tickets. Keine Umverteilung nötig.`);
              return;
          }

          const leaveUntilDate = parseISODate(user.availability.leaveUntil);
          if (leaveUntilDate) leaveUntilDate.setHours(23, 59, 59, 999);

          // 1. Identify tickets to move
          const ticketsToMove = userTickets.filter(t => {
              // If indefinite absence (no date), move ALL open tickets
              if (!leaveUntilDate) return true;
              
              // Otherwise, check specific criteria for dated absence
              if (t.priority === Priority.Hoch) return true;
              if (t.status === Status.Ueberfaellig) return true;
              
              // Check due date
              if (t.dueDate) {
                  const dueDate = parseGermanDate(t.dueDate);
                  if (dueDate && dueDate.getTime() <= leaveUntilDate.getTime()) {
                      return true;
                  }
              }
              return false;
          });

          if (ticketsToMove.length === 0) {
              alert(`Info: ${displayNameShort(user.name)} hat ${userTickets.length} offene Tickets, aber keines davon fällt in den Abwesenheitszeitraum (bis ${user.availability.leaveUntil}) oder ist kritisch.`);
              return;
          }

          // 2. Identify available technicians
          const availableTechnicians = users.filter(u => 
              (u.role === Role.Technician || u.role === Role.Housekeeping) && 
              u.isActive && 
              (u.availability.status === AvailabilityStatus.Available) &&
              u.id !== user.id
          );

          if (availableTechnicians.length === 0) {
              alert(`KRITISCH: Es wurden ${ticketsToMove.length} Tickets zur Umverteilung identifiziert, aber es gibt KEINE verfügbaren Bearbeiter (Status 'Verfügbar').\n\nBitte setzen Sie einen anderen Bearbeiter auf 'Verfügbar'.`);
              return;
          }

          // 3. Initialize Load Map
          const techLoadMap = new Map<string, number>();
          availableTechnicians.forEach(tech => {
              const currentLoad = tickets.filter(t => t.technician === tech.name && t.status !== Status.Abgeschlossen).length;
              techLoadMap.set(tech.name, currentLoad);
          });

          let ticketsToUpdate = [...tickets];
          let movedCount = 0;

          // 4. Process each ticket
          ticketsToMove.forEach(ticket => {
              // A. Determine Required Skill
              let requiredSkill: string | null = null;
              for (const rule of appSettings.routingRules) {
                  const keywords = rule.keyword.split(',').map(k => k.trim().toLowerCase());
                  const textToSearch = `${ticket.title} ${ticket.description || ''}`.toLowerCase();
                  if (keywords.some(k => k && textToSearch.includes(k))) {
                      requiredSkill = rule.skill;
                      break;
                  }
              }

              // B. Filter Candidates based on Skill
              let candidates = availableTechnicians;
              if (requiredSkill) {
                  const skilledCandidates = availableTechnicians.filter(u => u.skills.includes(requiredSkill!));
                  if (skilledCandidates.length > 0) {
                      candidates = skilledCandidates;
                  }
              }

              // C. Find Candidate with Lowest Load
              candidates.sort((a, b) => {
                  const loadA = techLoadMap.get(a.name) || 0;
                  const loadB = techLoadMap.get(b.name) || 0;
                  return loadA - loadB;
              });

              const bestCandidate = candidates[0];

              if (bestCandidate) {
                  // D. Assign Ticket
                  const ticketIndex = ticketsToUpdate.findIndex(t => t.id === ticket.id);
                  if (ticketIndex !== -1) {
                      const date = new Date();
                      const formattedDate = date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
                      const formattedTime = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
                      
                      const reason = leaveUntilDate ? `Abwesend bis ${user.availability.leaveUntil}` : 'Unbefristet abwesend';
                      const skillNote = requiredSkill ? ` (Skill-Match: ${requiredSkill})` : '';
                      const note = `AUTO-UMVERTEILUNG: Von ${user.name} zu ${bestCandidate.name}. Grund: ${reason}.${skillNote} (${formattedDate}, ${formattedTime})`;

                      const originalTicket = ticketsToUpdate[ticketIndex];
                      ticketsToUpdate[ticketIndex] = {
                          ...originalTicket,
                          technician: bestCandidate.name,
                          notes: [...(originalTicket.notes || []), note]
                      };
                      
                      // E. Update Load Immediately
                      const currentLoad = techLoadMap.get(bestCandidate.name) || 0;
                      techLoadMap.set(bestCandidate.name, currentLoad + 1);
                      
                      movedCount++;
                  }
              }
          });

          if (movedCount > 0) {
              const originalTickets = tickets;
              setTickets(ticketsToUpdate);
              ticketsToUpdate.forEach((t, i) => { if (t !== originalTickets[i]) saveTicketToFirebase(t, originalTickets[i]); });
              alert(`ERFOLG: ${movedCount} Tickets von ${displayNameShort(user.name)} wurden automatisch auf ${availableTechnicians.length} verfügbare Kollegen verteilt.`);
          }
      }
  };

  const handleManualRedistribution = () => {
      console.log("Manual redistribution triggered.");
      
      // 1. Identify absent users
      const absentUsers = users.filter(u => 
          (u.role === Role.Technician || u.role === Role.Housekeeping) && 
          (u.availability.status === AvailabilityStatus.OnLeave)
      );

      if (absentUsers.length === 0) {
          alert("Info: Es gibt aktuell keine abwesenden Bearbeiter.");
          return;
      }

      const originalTickets = [...tickets];
      let ticketsToUpdate = [...tickets];
      let movedTotal = 0;
      let logMessages: string[] = [];

      // 2. Find available technicians
      const availableTechnicians = users.filter(u => 
          (u.role === Role.Technician || u.role === Role.Housekeeping) && 
          u.isActive && 
          (u.availability.status === AvailabilityStatus.Available)
      );

      if (availableTechnicians.length === 0) {
          alert("Warnung: Es gibt abwesende Bearbeiter, aber KEINE verfügbaren Kollegen für eine Umverteilung!");
          return;
      }

      // 3. Initialize Load Map
      const techLoadMap = new Map<string, number>();
      availableTechnicians.forEach(tech => {
          const currentLoad = tickets.filter(t => t.technician === tech.name && t.status !== Status.Abgeschlossen).length;
          techLoadMap.set(tech.name, currentLoad);
      });

      // 4. Process each absent user
      absentUsers.forEach(absentUser => {
          const leaveUntilDate = parseISODate(absentUser.availability.leaveUntil);
          if (leaveUntilDate) leaveUntilDate.setHours(23, 59, 59, 999);

          // Find tickets to move
          const ticketsToMove = tickets.filter(t => {
              // Zentrale Regel: NIE Abgeschlossen/Zurückgestellt automatisch umverteilen
              if (t.technician !== absentUser.name || !canRedistribute(t)) return false;
              
              // If indefinite absence, move all
              if (!leaveUntilDate) return true;
              
              // Move high priority
              if (t.priority === Priority.Hoch) return true;
              
              // Move overdue
              if (t.status === Status.Ueberfaellig) return true;
              
              // Move if due date is within absence
              if (t.dueDate) {
                  const dueDate = parseGermanDate(t.dueDate);
                  if (dueDate && dueDate.getTime() <= leaveUntilDate.getTime()) {
                      return true;
                  }
              }
              return false;
          });

          if (ticketsToMove.length === 0) {
              logMessages.push(`- ${absentUser.name}: Keine kritischen Tickets gefunden.`);
              return;
          }

          ticketsToMove.forEach(ticket => {
              // Sort candidates by current load
              availableTechnicians.sort((a, b) => {
                  const loadA = techLoadMap.get(a.name) || 0;
                  const loadB = techLoadMap.get(b.name) || 0;
                  return loadA - loadB;
              });

              const targetTech = availableTechnicians[0];

              if (targetTech) {
                  const ticketIndex = ticketsToUpdate.findIndex(t => t.id === ticket.id);
                  if (ticketIndex !== -1) {
                      const date = new Date();
                      const formattedDate = date.toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
                      const formattedTime = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
                      const note = `MANUELLE UMVERTEILUNG: Von ${absentUser.name} an ${targetTech.name}. Grund: Abwesend bis ${absentUser.availability.leaveUntil || 'unbekannt'}. (${formattedDate}, ${formattedTime})`;

                      const originalTicket = ticketsToUpdate[ticketIndex];
                      ticketsToUpdate[ticketIndex] = {
                          ...originalTicket,
                          technician: targetTech.name,
                          notes: [...(originalTicket.notes || []), note]
                      };
                      
                      movedTotal++;
                      const currentLoad = techLoadMap.get(targetTech.name) || 0;
                      techLoadMap.set(targetTech.name, currentLoad + 1);
                  }
              }
          });
          logMessages.push(`- ${absentUser.name}: ${ticketsToMove.length} Tickets umverteilt.`);
      });

      if (movedTotal > 0) {
          setTickets(ticketsToUpdate);
          ticketsToUpdate.forEach((t, i) => { if (t !== originalTickets[i]) saveTicketToFirebase(t, originalTickets[i]); });
          alert(`Erfolg: ${movedTotal} Tickets wurden umverteilt.\n\nDetails:\n${logMessages.join('\n')}`);
      } else {
          alert(`Prüfung abgeschlossen. Keine Tickets mussten umverteilt werden.\n\nDetails:\n${logMessages.join('\n')}`);
      }
  };

  /** Anmeldung mit Firebase Auth. kind 'admin' = Admin-Formular, 'staff' = Service-Team-Formular. Gibt eine Fehlermeldung zurück oder null. */
  const handleLogin = async (name: string, password: string, kind: 'staff' | 'admin'): Promise<string | null> => {
    const trimmed = name.trim();
    if (!trimmed || !password) return 'Bitte Name und Passwort eingeben.';
    loginInFlightRef.current = true;
    try {
      let uid: string;
      try {
        uid = (await signInWithEmailAndPassword(auth, loginEmailFor(trimmed), toAuthPassword(password))).user.uid;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'auth/too-many-requests') return 'Zu viele Anmeldeversuche. Bitte einige Minuten warten und erneut versuchen.';
        if (code === 'auth/network-request-failed') return 'Keine Verbindung. Bitte Internetverbindung prüfen.';
        return kind === 'admin' ? 'Anmeldedaten sind ungültig.' : 'Anmeldedaten sind ungültig oder Konto inaktiv.';
      }
      const profile = await loadStaffProfile(uid).catch(() => null);
      const passt = !!profile && (kind === 'admin' ? profile.role === Role.Admin : profile.role !== Role.Admin);
      if (!profile || !passt) {
        await signOut(auth);
        return kind === 'admin' ? 'Anmeldedaten sind ungültig.' : 'Anmeldedaten sind ungültig oder Konto inaktiv.';
      }
      setStaffProfile(profile);
      setAuthState('staff');
      setCurrentView(profile.role === Role.Admin ? 'dashboard' : 'tech-dashboard');
      return null;
    } finally {
      loginInFlightRef.current = false;
    }
  };
  const handleLogout = () => { setCurrentView('dashboard'); void signOut(auth); };

  // Dezenter Auto-Hide-Scrollbalken im Hauptbereich: `is-scrolling` nur während
  // des Scrollens setzen, ~0,9 s danach wieder entfernen (CSS faded den Thumb).
  useEffect(() => {
    const main = document.querySelector('main');
    if (!main) return;
    let hideTimer: number | undefined;
    const onScroll = () => {
      main.classList.add('is-scrolling');
      if (hideTimer) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => main.classList.remove('is-scrolling'), 1200);
    };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      main.removeEventListener('scroll', onScroll);
      if (hideTimer) window.clearTimeout(hideTimer);
    };
  }, [currentUser, currentView]);

  /** Einstellungen fürs Melder-Portal: nur die öffentlichen Felder (Name, Kategorien, Wartungsmodus) */
  const portalAppSettings = useMemo<AppSettings>(() => authState === 'staff' ? appSettings : ({
    ...DEFAULT_APP_SETTINGS,
    ...(portalPublic ? {
      appName: portalPublic.appName || DEFAULT_APP_SETTINGS.appName,
      portalSubtitle: portalPublic.portalSubtitle ?? DEFAULT_APP_SETTINGS.portalSubtitle,
      portalMaintenance: portalPublic.portalMaintenance ?? DEFAULT_APP_SETTINGS.portalMaintenance,
      ticketCategories: portalPublic.ticketCategories as AppSettings['ticketCategories'],
    } : { ticketCategories: [] }),
  }), [portalPublic, authState, appSettings]);

  /** Benutzerverwaltung (nur Admins): Konto/Passwort/Rolle über die Cloud Function – ein Browser darf fremde Passwörter nicht setzen. */
  const manageUser = async (payload: { action: 'create' | 'setPassword' | 'update' | 'delete'; userId: string; name?: string; role?: Role; password?: string; active?: boolean }): Promise<ManageUserResult> => {
    try {
      await httpsCallable(functions, 'adminManageUser')(payload);
      return { ok: true, code: '', message: '' };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const code = String(e.code || '').replace('functions/', '');
      return { ok: false, code, message: code === 'internal' || code === 'unavailable' || code === 'not-found' && !e.message ? 'Der Dienst ist im Moment nicht erreichbar. Bitte später erneut versuchen.' : (e.message || 'Unbekannter Fehler.') };
    }
  };

  const portalElement = (
    <Portal
      appSettings={portalAppSettings}
      onLogin={handleLogin}
      onAddTicket={handleAddNewTicket}
      onUpdateTicket={handlePortalTicketUpdate}
      locations={authState === 'staff' ? activeLocations.map((a) => a.name) : (portalPublic?.locations ?? [])}
      staffLoginNames={portalPublic?.staffLoginNames ?? []}
      dataReady={publicReady || authState === 'staff'}
    />
  );

  if (authState === 'loading') {
    return (
      <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f6f7f9', fontFamily: 'Inter, -apple-system, Segoe UI, Roboto, Arial, sans-serif', color: '#6b7280' }}>
        Wird geladen…
      </div>
    );
  }
  if (!currentUser) {
    return portalElement;
  }
  
  const renderCurrentView = () => {
    switch (currentView) {
        case 'dashboard':
        case 'tech-dashboard':
          return (
            <KanbanBoard
              panelEmbed
              tickets={filteredTickets}
              technicians={activeTechnicians}
              onUpdateTicket={handleTicketUpdate}
              onSelectTicket={setSelectedTicket}
              selectedTicket={selectedTicket}
              currentUser={currentUser}
            />
          );
        case 'tickets': return <TicketTableView tickets={filteredTickets} onUpdateTicket={handleTicketUpdate} onSelectTicket={setSelectedTicket} selectedTicketIds={selectedTicketIds} setSelectedTicketIds={setSelectedTicketIds} selectedTicket={selectedTicket} groupBy={groupBy} showRoutineSection={false} currentUser={currentUser} />;
        case 'routines': return (
          <RoutineSchedulesView
            userRole={currentUser.role}
            userName={currentUser.name}
            schedules={appSettings.routineSchedules as any}
            users={users}
            rpHolidayYmdList={rpHolidayYmdList}
            completions={effectiveCompletions}
            onComplete={handleRoutineDayComplete}
            onUncomplete={handleRoutineDayUncomplete}
            onSaveSchedule={handleSaveRoutineSchedule}
            onDeleteSchedule={handleDeleteRoutineSchedule}
            onTransfer={handleTransferRoutine}
            onToggleSubtask={handleToggleRoutineSubtask}
            onComment={handleRoutineComment}
            acknowledgedMissedRoutines={appSettings.acknowledgedMissedRoutines || []}
            onAcknowledgeMissed={handleAcknowledgeMissedRoutine}
            onReorder={(fromId, toId) => {
              setAppSettings(prev => {
                const list = [...(prev.routineSchedules || [])] as any[];
                const fromIdx = list.findIndex(x => x.id === fromId);
                const toIdx = list.findIndex(x => x.id === toId);
                if (fromIdx === -1 || toIdx === -1) return prev;
                const [moved] = list.splice(fromIdx, 1);
                list.splice(toIdx, 0, moved);
                return { ...prev, routineSchedules: list as any };
              });
            }}
          />
        );
        case 'routine-nachweis':
          return (
            <RoutineNachweisView
              schedules={appSettings.routineSchedules as any}
              completions={effectiveCompletions}
              users={users}
              userRole={currentUser.role}
              userName={currentUser.name}
              rpHolidayYmdList={rpHolidayYmdList}
              missedSinceYmd={ROUTINE_WARN_START}
              onSetCompletion={handleSetRoutineCompletion}
              onToggleSubtask={handleToggleRoutineSubtask}
              onAdminRetroSetDay={handleAdminRetroSetDay}
              onCorrectCompletion={handleCorrectCompletion}
            />
          );
        case 'erledigt': return <ErledigtTableView
          tickets={filteredTickets}
          onSelectTicket={setSelectedTicket}
          selectedTicket={selectedTicket}
          onDeleteTicket={handleDeleteTicket}
          userRole={currentUser?.role}
          selectedMonth={completedMonth}
          selectedYear={completedYear}
          onMonthChange={setCompletedMonth}
          onYearChange={setCompletedYear}
          onReload={loadCompletedTicketsForMonth}
          isLoading={isLoadingCompleted}
          loadError={completedLoadError}
        />;
        case 'reports': {
          return <ReportsView activeTickets={tickets} completedTickets={completedTickets} completedMonth={completedMonth} completedYear={completedYear} onLoadMonth={(m, y) => { setCompletedMonth(m); setCompletedYear(y); setReportYearTickets([]); setReportLoadedYear(null); void loadCompletedTicketsForMonth(m, y); }} users={users} appSettings={appSettings} routineSchedules={appSettings.routineSchedules as any} routineCompletions={effectiveCompletions} rpHolidayYmdList={rpHolidayYmdList} reportYearTickets={reportYearTickets} reportLoadedYear={reportLoadedYear} isLoadingReportYear={isLoadingReportYear} onLoadYearForStats={loadYearForReports} />;
        }
        case 'techniker': return <TechnicianView tickets={listenBenchTickets} technicians={users.filter(u => (u.role === Role.Technician || u.role === Role.Housekeeping) && u.isActive)} onTechnicianSelect={(f) => { setFilters(prev => ({ ...prev, ...f })); setCurrentView('tickets');}} onFilter={(f) => { setFilters(prev => ({ ...prev, ...f })); setCurrentView('tickets');}} />;
        case 'settings': return <SettingsView users={users} setUsers={setUsers} onManageUser={manageUser} locations={locations} setLocations={setLocations} assets={assets} setAssets={setAssets} maintenancePlans={maintenancePlans} setMaintenancePlans={setMaintenancePlans} appSettings={appSettings} setAppSettings={handleAppSettingsChange} onResendConfirmationMailsForEntryDate={handleResendConfirmationMailsForEntryDate} onSendTestEmail={handleSendTestEmail} />;
        case 'veranstaltungen': return (
          <EventsView
            events={drkEvents}
            loadError={eventsLoadError}
            tickets={tickets}
            completedTickets={completedTickets}
            userRole={currentUser.role}
            users={users}
            onSaveEvent={handleSaveEvent}
            onDeleteEvent={handleDeleteEvent}
            onHardDeleteEvent={handleHardDeleteEvent}
            onUnarchiveEvent={handleUnarchiveEvent}
            onSelectTicket={setSelectedTicket}
            onOpenTicketId={handleOpenEventTicket}
          />
        );
        case 'zurueckgestellt': return (
          <ZurückgestelltView
            tickets={[...tickets, ...routineTickets]}
            onUpdateTicket={handleTicketUpdate}
            onSelectTicket={setSelectedTicket}
            selectedTicket={selectedTicket}
            userRole={currentUser.role}
            currentUserName={currentUser.name}
          />
        );
        default: return (
          <KanbanBoard
            tickets={filteredTickets}
            technicians={activeTechnicians}
            onUpdateTicket={handleTicketUpdate}
            onSelectTicket={setSelectedTicket}
            selectedTicket={selectedTicket}
            currentUser={currentUser}
          />
        );
    }
  }

  const isKanbanWorkbench = currentView === 'dashboard' || currentView === 'tech-dashboard';

  return (
    <div className="app-layout">
      <AppTopBar collapsed={isSidebarCollapsed} search={filters.search} onSearch={search => setFilters(previous => ({...previous, search}))} showSearch={['dashboard', 'tech-dashboard', 'tickets', 'erledigt', 'parked'].includes(currentView)} />
      <Sidebar
        appSettings={appSettings}
        isCollapsed={isSidebarCollapsed}
        setCollapsed={setSidebarCollapsed}
        theme={theme}
        setTheme={setTheme}
        currentView={currentView}
        setCurrentView={changeView}
        onLogout={handleLogout}
        userRole={currentUser.role}
        userName={displayNameShort(currentUser.name)}
        userNameFull={currentUser.name}
        userColor={currentUser.color ?? null}
        tickets={ticketsForUser}
        onNewTicketClick={() => { if (window.innerWidth < 768) setSidebarCollapsed(true); setIsModalOpen(true); }}
        onExportPDF={handleExportPDF}
        onExportCSV={handleExportCSV}
        isSyncing={isSyncing}
        lastSyncTime={lastSyncTime}
        brevoMailOk={currentUser.role === Role.Admin ? brevoMailOk : null}
        brevoMailLastChecked={currentUser.role === Role.Admin ? brevoMailLastChecked : null}
        missedRoutinesCount={missedRoutines.length}
        drkEvents={drkEvents}
        eventTickets={tickets.filter(t => t.origin === 'event')}
        completedEventTickets={completedTickets.filter(t => t.origin === 'event')}
      />
      <main>
        {/* Hamburger-Menü auf Handy */}
        <div className="mobile-menu-row" style={{ alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <button
            className="mobile-menu-btn"
            onClick={() => setSidebarCollapsed(false)}
            aria-label="Menü öffnen"
          >
            <i className="ti ti-menu-2" aria-hidden />
          </button>
        </div>
        {currentUser?.role === Role.Admin && brevoAdminAlert && !brevoAlertSuppressed && (
          <div
            role="alert"
            style={{
              margin: '0 0 12px',
              padding: '12px 14px',
              borderRadius: 10,
              border: '1px solid rgba(180, 35, 24, 0.45)',
              background: 'rgba(220, 53, 69, 0.12)',
              color: 'var(--text-primary)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '10px 14px',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <strong>E-Mail-Versand (Brevo):</strong> funktioniert gerade nicht
              {brevoAdminAlert.status ? ` (HTTP ${brevoAdminAlert.status})` : ''}. Meldungen mit E-Mail können keine
              Bestätigung verschicken. Bitte API-Key in Brevo prüfen und{' '}
              <code style={{ fontSize: '0.9em' }}>functions/.env → BREVO_API_KEY</code> aktualisieren, dann neu deployen.
              <div style={{ marginTop: 8, fontSize: 13, opacity: 0.92, wordBreak: 'break-word' }}>
                {brevoAdminAlert.message}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ flexShrink: 0 }}
              onClick={() => setBrevoAlertSuppressed(true)}
            >
              Ausblenden
            </button>
          </div>
        )}
        {/* Zurückgestellt Reminder Banner */}
        {dueParkedTickets.length > 0 && (
          <div
            role="alert"
            style={{
              marginTop: 12,
              marginBottom: 4,
              padding: '10px 14px',
              borderRadius: 10,
              border: '1px solid rgba(255, 140, 0, 0.35)',
              background: 'rgba(255, 140, 0, 0.1)',
              color: '#854F0B',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              fontWeight: 700,
              fontSize: 14,
              cursor: 'pointer',
            }}
            onClick={() => {
              // Update nextReminderDate for all due parked tickets
              const todayStr = new Date().toISOString().split('T')[0];
              dueParkedTickets.forEach(t => {
                if (!t.parkReminderInterval) return;
                const next = new Date();
                next.setDate(next.getDate() + t.parkReminderInterval * 7);
                const nextStr = next.toISOString().split('T')[0];
                if (nextStr !== todayStr) {
                  saveTicketToFirebase({ ...t, parkReminderNextDate: nextStr });
                }
              });
              changeView('zurueckgestellt');
            }}
          >
            <span style={{ flexShrink: 0, width: 32, height: 32, borderRadius: 8, background: 'rgba(255,140,0,0.9)', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
              <i className="ti ti-parking" style={{ fontSize: 18 }} aria-hidden="true" />
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>
              {dueParkedTickets.length === 1
                ? '1 zurückgestellter Auftrag wartet auf Überprüfung'
                : `${dueParkedTickets.length} zurückgestellte Aufträge warten auf Überprüfung`}
            </span>
            <span style={{ flexShrink: 0, opacity: 0.8 }}>
              <i className="ti ti-chevron-right" style={{ fontSize: 20 }} aria-hidden="true" />
            </span>
          </div>
        )}
        {/* Nachrichten-Badge: wird in der FilterBar rechts angezeigt (messageActivityCount-Prop) */}
        <OverdueWarning
          items={myOverdue}
          onSelectTicket={setSelectedTicket}
          onShowAll={() => { changeView('tickets'); setFilters(prev => ({ ...prev, status: Status.Ueberfaellig })); }}
        />
        {/* Vergessene Serienaufträge – prominenter Warnblock (bleibt stehen bis erledigt) */}
        {missedRoutines.length > 0 && currentView !== 'dashboard' && currentView !== 'tech-dashboard' && (
          <div
            role="alert"
            style={{
              marginTop: 12,
              marginBottom: 8,
              maxWidth: 2400,
              width: '100%',
              marginLeft: 'auto',
              marginRight: 'auto',
              boxSizing: 'border-box',
              borderRadius: 12,
              border: '1.5px solid rgba(220, 38, 38, 0.45)',
              background: 'rgba(220, 38, 38, 0.06)',
              overflow: 'hidden',
              boxShadow: '0 1px 3px rgba(220,38,38,0.10)',
            }}
          >
            <style>{`
              .missed-routine-row { transition: background 0.12s ease; }
              .missed-routine-row:hover { background: rgba(220,38,38,0.09); }
            `}</style>
            {/* Kopfzeile */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', background: 'rgba(220,38,38,0.10)', borderBottom: '1px solid rgba(220,38,38,0.18)' }}>
              <span style={{ flexShrink: 0, width: 38, height: 38, borderRadius: 9, background: 'rgba(220,38,38,0.95)', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                <i className="ti ti-alert-triangle" style={{ fontSize: 21 }} aria-hidden="true" />
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 800, fontSize: 16, color: '#9B1C1C', letterSpacing: '0.01em' }}>
                  {missedRoutines.length === 1
                    ? '1 Serienauftrag wurde vergessen'
                    : `${missedRoutines.length} Serienaufträge wurden vergessen`}
                </div>
                <div style={{ fontWeight: 500, fontSize: 12.5, color: '#7A2020' }}>
                  Nicht rechtzeitig erledigt – bitte nachholen oder prüfen.
                </div>
              </div>
              <button
                type="button"
                onClick={() => changeView('routines')}
                style={{ flexShrink: 0, background: 'rgba(220,38,38,0.95)', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 13px', fontWeight: 700, fontSize: 13, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                Alle ansehen <i className="ti ti-chevron-right" style={{ fontSize: 16 }} aria-hidden="true" />
              </button>
            </div>
            {/* Liste der vergessenen Aufträge */}
            <div>
              {missedRoutines.slice(0, 6).map(({ schedule, ymd, assignee }, i) => (
                <div
                  key={schedule.id}
                  className="missed-routine-row"
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderTop: i === 0 ? 'none' : '1px solid rgba(220,38,38,0.10)' }}
                >
                  <i className="ti ti-repeat" style={{ fontSize: 16, color: '#B91C1C', flexShrink: 0 }} aria-hidden="true" />
                  <span onClick={() => changeView('routines')} style={{ fontWeight: 600, fontSize: 14, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0, cursor: 'pointer' }}>
                    {schedule.title}
                  </span>
                  {schedule.area ? <span style={{ fontSize: 12.5, color: 'var(--text-muted)', flexShrink: 0, whiteSpace: 'nowrap' }}>{schedule.area}</span> : null}
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: '#B91C1C', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                    <i className="ti ti-calendar" style={{ fontSize: 14 }} aria-hidden="true" />
                    fällig war {ymd.split('-').reverse().join('.')}
                  </span>
                  {assignee && assignee !== '—' ? (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', flexShrink: 0, whiteSpace: 'nowrap' }}>· {displayNameShort(assignee)}</span>
                  ) : null}
                  {currentUser.role === Role.Admin && (
                    <button
                      title="Zur Kenntnis genommen – aus Liste entfernen"
                      onClick={() => handleAcknowledgeMissedRoutine(schedule.id, ymd)}
                      style={{ flexShrink: 0, background: 'rgba(220,38,38,0.08)', border: '1px solid rgba(220,38,38,0.25)', borderRadius: 6, padding: '3px 8px', fontSize: 12, color: '#B91C1C', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}
                    >
                      <i className="ti ti-check" style={{ fontSize: 13 }} aria-hidden="true" />
                      Quittieren
                    </button>
                  )}
                </div>
              ))}
              {missedRoutines.length > 6 && (
                <div
                  className="missed-routine-row"
                  onClick={() => changeView('routines')}
                  style={{ padding: '10px 16px', borderTop: '1px solid rgba(220,38,38,0.10)', fontSize: 13, fontWeight: 700, color: '#9B1C1C', cursor: 'pointer' }}
                >
                  und {missedRoutines.length - 6} weitere … alle ansehen
                </div>
              )}
            </div>
          </div>
        )}
        {(currentView === 'dashboard' || currentView === 'tech-dashboard') && (
          <div style={{ display: 'flex', gap: 12, marginTop: 12, marginBottom: 12, maxWidth: 2400, width: '100%', marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' }}>
            {/* Linke Alert-Karte */}
            {currentView === 'dashboard' && newMeldungenCount > 0 && (
              <div
                role="alert"
                style={{
                  flex: '1 1 0%',
                  minWidth: 0,
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: '1px solid rgba(220, 53, 69, 0.35)',
                  background: 'rgba(220, 53, 69, 0.08)',
                  color: 'var(--text-primary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  fontWeight: 700,
                  fontSize: 15,
                }}
              >
                <span style={{ flexShrink: 0, width: 36, height: 36, borderRadius: 8, background: 'var(--accent-danger)', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                  <i className="ti ti-alert-circle" style={{ fontSize: 20 }} />
                </span>
                <span style={{ flex: 1, minWidth: 0, textAlign: 'center' }}>
                  {newMeldungenCount === 1
                    ? '1 neue Meldung wartet auf Bearbeiter-Zuweisung'
                    : `${newMeldungenCount} neue Meldungen warten auf Bearbeiter-Zuweisung`}
                </span>
                <span style={{ flexShrink: 0, opacity: 0.85 }}>
                  <i className="ti ti-chevron-right" style={{ fontSize: 22 }} />
                </span>
              </div>
            )}
            {currentView === 'tech-dashboard' && techOffeneCount > 0 && (
              <div
                role="alert"
                style={{
                  flex: '1 1 0%',
                  minWidth: 0,
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: '1px solid rgba(234, 179, 8, 0.5)',
                  background: 'rgba(234, 179, 8, 0.1)',
                  color: '#854F0B',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  fontWeight: 700,
                  fontSize: 15,
                }}
              >
                <span style={{ flexShrink: 0, width: 36, height: 36, borderRadius: 8, background: '#d97706', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                  <i className="ti ti-alert-circle" style={{ fontSize: 20 }} />
                </span>
                <span style={{ flex: 1, minWidth: 0, textAlign: 'center' }}>
                  {techOffeneCount === 1
                    ? 'Dir wurde 1 Ticket zugewiesen — bitte auf „In Arbeit" setzen'
                    : `Dir wurden ${techOffeneCount} Tickets zugewiesen — bitte auf „In Arbeit" setzen`}
                </span>
                <span style={{ flexShrink: 0, opacity: 0.85 }}>
                  <i className="ti ti-chevron-right" style={{ fontSize: 22 }} />
                </span>
              </div>
            )}
            {/* Rechte Karte: Serientermine */}
            <DashboardRoutineLinkBar
              overdueTitles={missedRoutines.map(m => m.schedule.title)}
              schedules={appSettings.routineSchedules as any}
              users={users}
              userRole={currentUser.role}
              userName={currentUser.name}
              completions={effectiveCompletions}
              rpHolidayYmdList={rpHolidayYmdList}
              onOpenRoutines={() => changeView('routines')}
              inline
            />
          </div>
        )}
        {isKanbanWorkbench ? (
          <div className="kanban-workbench">
            <style>{`
              .kanban-workbench {
                max-width: 2400px;
                width: 100%;
                margin: 1.25rem auto 0;
                box-sizing: border-box;
                background: transparent;
              }
            `}</style>
            <FilterBar
              filters={filters}
              setFilters={setFilters}
              locations={locationOptionsWithCounts}
              technicians={['Alle', ...activeTechnicians.map((t) => t.name)]}
              statuses={STATUSES}
              reporters={reporterOptions}
              userRole={currentUser.role}
              groupBy={groupBy}
              setGroupBy={setGroupBy}
              currentView={currentView}
              statusCounts={listStatusCounts}
              messageActivity={messageActivityTickets} onOpenTicket={setSelectedTicket}
              panelEmbed
            />
            {renderCurrentView()}
          </div>
        ) : (
          <>
            {selectedTicketIds.length > 0 && (currentView === 'tickets' || currentView === 'erledigt') ? (
              <BulkActionBar selectedCount={selectedTicketIds.length} technicians={allTechnicianNames} statuses={Object.values(Status)} onBulkUpdate={handleBulkUpdate} onBulkDelete={handleBulkDelete} onClearSelection={() => setSelectedTicketIds([])} />
            ) : (
              (currentView === 'tickets' || currentView === 'erledigt' || currentView === 'techniker') && (
                <>
                  <FilterBar filters={filters} setFilters={setFilters} locations={locationOptionsWithCounts} technicians={['Alle', ...activeTechnicians.map((t) => t.name)]} statuses={STATUSES} reporters={reporterOptions} userRole={currentUser.role} groupBy={groupBy} setGroupBy={setGroupBy} currentView={currentView} statusCounts={listStatusCounts} messageActivity={messageActivityTickets} onOpenTicket={setSelectedTicket} />
                  {completedSearchCount > 0 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.6rem 1rem', background: '#e6f1fb', border: '1px solid #b5d4f4', borderRadius: 8, fontSize: '0.875rem', color: '#185fa5' }}>
                      <i className="ti ti-search" />
                      <span><strong>{completedSearchCount}</strong> abgeschlossene Ticket{completedSearchCount !== 1 ? 's' : ''} gefunden</span>
                      <button
                        onClick={() => setCurrentView('erledigt')}
                        style={{ marginLeft: 'auto', background: '#185fa5', color: '#fff', border: 'none', borderRadius: 6, padding: '4px 12px', fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer' }}
                      >
                        In Abgeschlossen anzeigen →
                      </button>
                    </div>
                  )}
                </>
              )
            )}
            {renderCurrentView()}
          </>
        )}
      </main>
      {isModalOpen && <NewTicketModal onClose={() => setIsModalOpen(false)} onSave={handleAddNewTicket} locations={activeLocations.map(a => a.name)} technicians={activeTechnicians} appSettings={appSettings} compressImage={compressImage} currentUserName={currentUser?.name ?? ''} tickets={tickets}/>}
      <CompleteOrderDialog
        open={!!completeOrderDialog}
        ticketId={completeOrderDialog?.draft.id ?? ''}
        ticketTitle={completeOrderDialog?.draft.title ?? ''}
        missingWorkTime={!!completeOrderDialog && (completeOrderDialog.draft.workTimeEntries || []).reduce((sum, entry) => sum + entry.minutes, 0) === 0}
        onConfirm={handleCompleteOrderConfirm}
        onEnterWorkTime={handleCompleteOrderEnterTime}
        onCancel={handleCompleteOrderCancel}
      />
      {selectedTicket && <TicketDetailSidebar ticket={selectedTicket} onClose={() => setSelectedTicket(null)} onUpdateTicket={handleTicketUpdate} users={users} statuses={Object.values(Status)} currentUser={currentUser} appSettings={appSettings} />}
      {showPortalOverlay && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.35)',
            zIndex: 9999,
            overflow: 'auto',
            padding: '24px 12px',
          }}
        >
          <div style={{ maxWidth: 980, margin: '0 auto' }}>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
              <button
                onClick={() => setShowPortalOverlay(false)}
                style={{
                  background: '#fff',
                  border: '1px solid rgba(0,0,0,0.12)',
                  borderRadius: 10,
                  padding: '10px 14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Zurück zum Dashboard
              </button>
            </div>
            <div style={{ borderRadius: 14, overflow: 'hidden', boxShadow: '0 2px 16px rgba(0,0,0,.18)' }}>
              {portalElement}
            </div>
          </div>
        </div>
      )}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
export default App;
