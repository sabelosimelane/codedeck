import React from 'react';
import { Bot, Pause, TriangleAlert } from 'lucide-react';
import { driverAttention } from '../../../../shared/driver-attention.mjs';
import './terminal-driver.css';

const LABELS = { decision: 'Needs you', delivery: 'Delivery issue', paused: 'Paused' };
const statusOf = attention => attention === null ? 'on' : LABELS[attention].toLowerCase();

export function driverBadge(driver) {
  const attention = driverAttention(driver);
  return { attention, status: statusOf(attention), count: `${driver.promptsSent} of ${driver.promptCap} prompts` };
}

/** Projects and split tabs count decisions separately, even when another pane has a delivery issue. */
export function driverSummary(drivers) {
  const counts = { decision: 0, delivery: 0, paused: 0 };
  for (const driver of drivers) {
    const attention = driverAttention(driver);
    if (attention !== null) counts[attention] += 1;
  }
  const kinds = Object.keys(counts).filter(kind => counts[kind] > 0);
  const count = drivers.length;
  if (kinds.length === 0) return { attention: null, label: `Driver on in ${count} ${count === 1 ? 'terminal' : 'terminals'}` };
  const label = kinds.map(kind => {
    const name = kind === 'decision' ? 'Driver needs you' : LABELS[kind];
    if (count === 1) return kind === 'decision' ? 'Driver needs your decision' : `${name} in 1 terminal`;
    return `${name} in ${counts[kind]} of ${count} terminals`;
  }).join(' · ');
  return { attention: kinds[0], label };
}

/** Opens the driver of one terminal. `driver` is the one that is on in it, or null. */
export default function DriverButton({ sessionId, driver, disabled, onOpen }) {
  const driving = driver !== null;
  const { attention, status, count } = driving ? driverBadge(driver) : { attention: null };
  const name = `Driver for ${sessionId}${driving ? `: ${status}, ${count}` : ''}`;
  return (
    <button type="button" className="terminal-action-btn driver-button" data-driving={String(driving)} data-blocked={String(attention !== null)} data-attention={attention} aria-label={name} title={name} disabled={disabled} onClick={onOpen}>
      <Bot size={13} />
      {driving && <span>{attention === null ? `${driver.promptsSent}/${driver.promptCap}` : LABELS[attention]}</span>}
    </button>
  );
}

export function DriverTabIcon({ drivers }) {
  const { attention, label } = driverSummary(drivers);
  const Icon = attention === 'delivery' ? TriangleAlert : attention === 'paused' ? Pause : Bot;
  const title = drivers.length > 1 ? label : `Driver ${statusOf(attention)}`;
  return (
    <span className="driver-tab-icon" data-testid="terminal-tab-driver" data-blocked={String(attention !== null)} data-attention={attention} role="img" aria-label={drivers.length > 1 ? title : `${title}:`} title={title}>
      <Icon size={11} />
    </span>
  );
}
