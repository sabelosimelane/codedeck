import React from 'react';
import { Bot } from 'lucide-react';
import './terminal-driver.css';

/** Opens the driver of one terminal. `driver` is the one that is on in it, or null. */
export default function DriverButton({ sessionId, driver, disabled, onOpen }) {
  const driving = driver !== null;
  const blocked = driving && driver.activity === 'blocked';
  const name = `Driver for ${sessionId}${driving ? `: ${blocked ? 'needs you' : 'on'}, ${driver.promptsSent} of ${driver.promptCap} prompts` : ''}`;
  return (
    <button type="button" className="terminal-action-btn driver-button" data-driving={String(driving)} data-blocked={String(blocked)} aria-label={name} title={name} disabled={disabled} onClick={onOpen}>
      <Bot size={13} />
      {driving && <span>{blocked ? 'Needs you' : `${driver.promptsSent}/${driver.promptCap}`}</span>}
    </button>
  );
}

/** `blocked` says whether a driver in this tab waits for its owner. */
export function DriverTabIcon({ blocked }) {
  return (
    <span className="driver-tab-icon" data-testid="terminal-tab-driver" data-blocked={String(blocked)} role="img" aria-label={blocked ? 'Driver needs you:' : 'Driver on:'} title={blocked ? 'A driver needs you' : 'A driver is on'}>
      <Bot size={11} />
    </span>
  );
}
