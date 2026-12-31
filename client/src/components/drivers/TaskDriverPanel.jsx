import React, { useState } from 'react';
import { Button, Note, TextArea } from '../ui/index.jsx';
import DriverDialog from './DriverDialog.jsx';
import './terminal-driver.css';

const ACTIVITIES = {
  waiting_for_agent: 'Driving: waiting for a worker',
  deciding: 'Driving: deciding',
  sending: 'Driving: sending a prompt',
  launching: 'Driving: opening a worker',
  blocked: 'Blocked: needs you',
};
const STOP_LABELS = {
  owner: 'Switched off',
  end_state_reached: 'End state reached',
  session_ended: 'A worker terminal ended',
  driver_failed: 'Driver failed',
  task_ended: 'The task ended',
};

const textOf = turn => turn.prompt ?? turn.message ?? turn.action;

/** The record of one task driver: nominated agents, workers, and every action. */
export default function TaskDriverPanel({ title, driver, turns, turnsError, stopping, onStop, onReply, onDriveAgain, onClose }) {
  const [answer, setAnswer] = useState('');
  const stopped = driver.state === 'stopped';
  const blocked = driver.activity === 'blocked';
  const state = stopped ? `Stopped: ${STOP_LABELS[driver.stopReason] ?? driver.stopReason}` : ACTIVITIES[driver.activity] ?? driver.activity;
  return (
    <DriverDialog title={`Driver — ${title}`} onClose={onClose} width={680}
      footer={stopped
        ? <Button variant="primary" onClick={onDriveAgain}>Drive again</Button>
        : <Button variant="danger" className="driver-switch-off" onClick={onStop} disabled={stopping}>{stopping ? 'Switching off…' : 'Switch off'}</Button>}>
      <div className="driver-panel" data-view="record">
        <p className="driver-state" data-testid="task-driver-state">{state}</p>
        {driver.message !== null && <p className="driver-text driver-message" data-testid="task-driver-message">{driver.message}</p>}
        {blocked && (
          <form className="driver-form" onSubmit={event => { event.preventDefault(); if (answer.trim() !== '') onReply(answer.trim()); }}>
            <TextArea label="Reply" value={answer} rows={3} onChange={setAnswer} />
            <Button variant="primary" type="submit" disabled={answer.trim() === ''}>Send reply</Button>
          </form>
        )}
        <dl className="driver-facts">
          <dt>Workflow</dt><dd>Defect fix</dd>
          <dt>Bug</dt><dd className="driver-text" data-testid="task-driver-objective">{driver.objective}</dd>
          <dt>Driver</dt><dd>{`${driver.driverAgentName} · ${driver.driverEffort ?? 'CLI default'}`}</dd>
          <dt>Count</dt><dd>{`${driver.promptsSent} of ${driver.promptCap} prompts`}</dd>
          <dt>Review</dt><dd>{driver.reviewAccepted ? 'Accepted' : 'Not accepted yet'}</dd>
        </dl>
        <ul className="driver-turns" aria-label="Workers">
          {driver.workers.map(worker => (
            <li key={worker.role}>
              <span className="driver-turn-number">{worker.role}</span>
              <div>
                <p className="driver-text">{`${worker.agentName} · ${worker.effort ?? 'CLI default'}`}</p>
                <p className="driver-text driver-reason">{`${worker.status}${worker.sessionId ? ` · ${worker.sessionId}` : ''}`}</p>
              </div>
            </li>
          ))}
        </ul>
        {turnsError !== null && <Note tone="danger" role="alert">{`The record could not be read: ${turnsError}`}</Note>}
        {turns?.length === 0 && <p className="ui-field-hint">No actions yet.</p>}
        {turns?.length > 0 && (
          <ol className="driver-turns" aria-label="Turns">
            {turns.map(turn => (
              <li key={turn.seq} data-seq={turn.seq}>
                <span className="driver-turn-number">{turn.seq}</span>
                <div>
                  <p className="driver-text">{textOf(turn)}</p>
                  <p className="driver-text driver-reason">{turn.reason}</p>
                </div>
                <span className="driver-turn-status">{turn.role ?? turn.action}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </DriverDialog>
  );
}
