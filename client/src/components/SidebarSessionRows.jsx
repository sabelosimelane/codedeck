import React from 'react';
import { Bot } from 'lucide-react';
import { driverBadge } from './drivers/DriverButton.jsx';
import { getDisplayTerminalStatus, getVisualTerminalStatus } from '../utils/terminalActivity';

function formatTimeSince(isoString) {
  if (!isoString) return '';
  const secs = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
  if (secs < 5) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

const MARKS = { decision: '!', delivery: '×', paused: 'Ⅱ' };
const COLORS = { decision: 'var(--warning)', delivery: 'var(--danger)', paused: 'var(--text-muted)' };
export const driverColor = attention => attention === null ? 'var(--accent)' : COLORS[attention];

/** The mark of a driver that is on in a terminal, with its prompts sent of its limit, as on the terminal's own button. */
function DrivingMark({ sessionId, driver }) {
  const { attention, status, count } = driverBadge(driver);
  const label = `Driver ${status}: ${count}`;
  return (
    <span data-testid={`sidebar-session-driver-${sessionId}`} data-attention={attention} title={label} aria-label={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0, color: driverColor(attention), fontFamily: 'var(--font-mono)', fontSize: '10px', lineHeight: 1 }}>
      <Bot size={11} />{attention === null ? `${driver.promptsSent}/${driver.promptCap}` : MARKS[attention]}
    </span>
  );
}

export default function SidebarSessionRows({ sessions, finishedSessionIds, quietStatusSessionIds, mutedStatusSessionIds, waitingSessionIds, drivenSessions = new Map(), onOpenSession }) {
  return <>
                {sessions.map(session => {
                  const termStatus = getDisplayTerminalStatus(session, finishedSessionIds);
                  const visualStatus = getVisualTerminalStatus(session, finishedSessionIds, quietStatusSessionIds);
                  const isStatusMuted = mutedStatusSessionIds.has(session.sessionId);
                  const timeSince = formatTimeSince(session.lastOutputAt);
                  const dotColor = visualStatus === 'busy'
                    ? 'var(--accent)'
                    : visualStatus === 'finished'
                    ? 'var(--warning)'
                    : visualStatus === 'dead'
                    ? 'var(--danger)'
                    : 'var(--text-muted)';
                  return (
                    <button key={session.sessionId} type="button" className="sidebar-session-row" aria-label={`Go to terminal ${session.title || session.sessionId}`} onClick={event => { event.stopPropagation(); onOpenSession(session.sessionId); }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 16, minWidth: 0 }}>
                        <span
                          className={visualStatus === 'busy' ? 'terminal-dot-busy' : visualStatus === 'finished' ? 'terminal-dot-finished' : undefined}
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: '50%',
                            background: dotColor,
                            flexShrink: 0,
                            display: 'inline-block',
                          }}
                          title={`Terminal ${session.sessionId}: ${termStatus === 'finished' ? 'finished — needs attention' : termStatus}${isStatusMuted ? ' (status colors muted)' : ''}${waitingSessionIds.has(session.sessionId) ? ' (waiting)' : ''}`}
                        />
                        <span title={session.sessionId} style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                          {session.title || session.sessionId}
                        </span>
                        {drivenSessions.has(session.sessionId) && <DrivingMark sessionId={session.sessionId} driver={drivenSessions.get(session.sessionId)} />}
                        <span style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                          · {timeSince}
                        </span>
                      </div>
                      {session.lastOutputLine && (
                        <div style={{
                          marginLeft: 28,
                          marginTop: 2,
                          fontSize: '11px',
                          fontFamily: 'var(--font-mono)',
                          color: 'var(--text-muted)',
                          opacity: 0.6,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: 'calc(100% - 28px)',
                        }}>
                          {session.lastOutputLine}
                        </div>
                      )}
                    </button>
                  );
                })}
  </>;
}
