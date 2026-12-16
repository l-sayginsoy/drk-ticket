import React from 'react';
import { Ticket } from '../types';

interface Props {
  /** Überfällige Aufträge der angemeldeten Person, älteste zuerst */
  items: { ticket: Ticket; days: number }[];
  onSelectTicket: (ticket: Ticket) => void;
  onShowAll: () => void;
}

const MAX_ROWS = 3;

/** Handlungsaufforderung für Techniker und Hauswirtschaft. Bleibt stehen, bis kein eigener Auftrag mehr überfällig ist. */
export default function OverdueWarning({ items, onSelectTicket, onShowAll }: Props) {
  if (items.length === 0) return null;
  const rest = items.length - MAX_ROWS;
  return (
    <div role="alert" className="overdue-warning">
      <style>{`
        .overdue-warning { margin: 12px auto 8px; max-width: 2400px; width: 100%; box-sizing: border-box; border-radius: 12px; border: 1.5px solid rgba(220,38,38,0.55); background: rgba(220,38,38,0.06); overflow: hidden; flex-shrink: 0; }
        .overdue-warning-head { display: flex; align-items: center; gap: 12px; padding: 12px 16px; background: #B91C1C; color: #fff; }
        .overdue-warning-title { font-weight: 800; font-size: 16px; line-height: 1.35; }
        .overdue-warning-sub { font-size: 13px; line-height: 1.45; margin-top: 2px; }
        .overdue-warning-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px 16px; border: none; border-top: 1px solid rgba(220,38,38,0.14); background: none; font: inherit; color: var(--text-primary); text-align: left; cursor: pointer; }
        .overdue-warning-row:hover { background: rgba(220,38,38,0.09); }
        .overdue-warning-name { flex: 1; min-width: 0; font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .overdue-warning-days { flex-shrink: 0; font-size: 13px; font-weight: 700; color: var(--accent-danger); white-space: nowrap; }
      `}</style>
      <div className="overdue-warning-head">
        <i className="ti ti-alert-triangle" style={{ fontSize: 24, flexShrink: 0 }} aria-hidden="true" />
        <div>
          <div className="overdue-warning-title">
            {items.length === 1
              ? 'Handlungsbedarf: Du hast 1 überfälligen Auftrag. Bitte kümmere dich heute darum.'
              : `Handlungsbedarf: Du hast ${items.length} überfällige Aufträge. Bitte kümmere dich heute darum.`}
          </div>
          <div className="overdue-warning-sub">Erledigt? Bitte abschließen. Noch nicht möglich? Bitte neuen Termin setzen oder mit Begründung zurückstellen.</div>
        </div>
      </div>
      {items.slice(0, MAX_ROWS).map(({ ticket, days }) => (
        <button type="button" key={ticket.id} className="overdue-warning-row" onClick={() => onSelectTicket(ticket)}>
          <span className="overdue-warning-name">{ticket.title} · {ticket.area}</span>
          <span className="overdue-warning-days">seit {days} {days === 1 ? 'Tag' : 'Tagen'}</span>
        </button>
      ))}
      {rest > 0 && (
        <button type="button" className="overdue-warning-row" style={{ fontWeight: 700, fontSize: 13 }} onClick={onShowAll}>
          {rest === 1 ? '1 weiterer überfälliger Auftrag' : `${rest} weitere überfällige Aufträge`} · alle ansehen
        </button>
      )}
    </div>
  );
}
