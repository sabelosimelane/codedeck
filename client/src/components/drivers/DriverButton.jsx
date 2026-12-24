import React from 'react';
import { Bot } from 'lucide-react';
import './terminal-driver.css';

/** Opens the driver of one terminal. `driver` is the one that is on in it, or null. */
export default function DriverButton({ sessionId, driver, disabled, onOpen }) {
  const driving = driver !== null;
  const name = `Driver for ${sessionId}${driving ? `: on, ${driver.promptsSent} of ${driver.promptCap} prompts` : ''}`;
  return (
    <button type="button" className="terminal-action-btn driver-button" data-driving={String(driving)} aria-label={name} title={name} disabled={disabled} onClick={onOpen}>
      <Bot size={13} />
      {driving && <span>{`${driver.promptsSent}/${driver.promptCap}`}</span>}
    </button>
  );
}

export function DriverTabIcon() {
  return <span className="driver-tab-icon" data-testid="terminal-tab-driver" role="img" aria-label="Driver on:" title="A driver is on"><Bot size={11} /></span>;
}
