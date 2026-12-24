import React from 'react';
import { Button, Note } from '../ui/index.jsx';
import { DRIVER_STOP_LABELS, INPUT_LEFT_WARNING } from '../../../../shared/terminal-driver.mjs';
import DriverDialog from './DriverDialog.jsx';

const ACTIVITIES = {
  waiting_for_agent: 'Driving: waiting for the agent',
  deciding: 'Driving: deciding',
  sending: 'Driving: sending a prompt',
  blocked: 'Blocked: needs you',
};
// An `ask_owner` turn without words is from a driver that ended with its question.
const CLOSINGS = { ask_owner: 'Handed back to you', done: 'End state reached' };
// A prompt that was sent needs no label; the other three must not be mistaken for one.
const STATUSES = { pending: 'Pending', unconfirmed: 'Unconfirmed', not_accepted: 'Not accepted' };

const textOf = turn => (turn.action === 'prompt' ? turn.prompt : turn.message ?? CLOSINGS[turn.action]);
const labelOf = turn => (turn.message !== null ? 'Asked you' : STATUSES[turn.status]);

/** What one driver was asked to do, what it did and why it ended. `record` is `{ driver, turns, turnsError }`. */
export default function DriverPanel({ title, record, stale, stopping, busy, onStop, onDriveAgain, onClose }) {
  const { driver, turns, turnsError } = record;
  const stopped = driver.state === 'stopped';
  const blocked = driver.activity === 'blocked';
  // The owner is asked about such a prompt in the next turn. Once the driver went on from there, they have looked.
  const inputLeft = (stopped || blocked) && turns?.slice(-2).some(turn => turn.status === 'unconfirmed');
  return (
    <DriverDialog title={`Driver — ${title}`} onClose={onClose} width={680}
      footer={stopped
        ? <Button variant="primary" onClick={onDriveAgain} disabled={busy}>Drive again</Button>
        : <Button variant="danger" onClick={onStop} disabled={stopping}>{stopping ? 'Switching off…' : 'Switch off'}</Button>}>
      <p className="driver-state" data-testid="driver-state" data-state={blocked ? 'blocked' : driver.state}>
        {stopped ? `Stopped: ${DRIVER_STOP_LABELS[driver.stopReason]}` : ACTIVITIES[driver.activity]}
      </p>
      {stale !== null && <Note tone="warning" role="status">{`This may be out of date: ${stale}`}</Note>}
      {driver.message !== null && <p className="driver-text driver-message" data-testid="driver-message">{driver.message}</p>}
      {blocked && <p className="ui-field-hint">Answer in the terminal. The driver goes on when the agent works again.</p>}
      {inputLeft && <Note tone="warning">{INPUT_LEFT_WARNING}</Note>}
      <dl className="driver-facts">
        <dt>Objective</dt><dd className="driver-text" data-testid="driver-objective">{driver.objective}</dd>
        <dt>Agent</dt><dd>{driver.agentName}</dd>
        <dt>Effort</dt><dd>{driver.effort ?? 'CLI default'}</dd>
        <dt>Count</dt><dd>{`${driver.promptsSent} of ${driver.promptCap} prompts`}</dd>
      </dl>
      {turnsError !== null && <Note tone="danger" role="alert">{`The prompts could not be read: ${turnsError}`}</Note>}
      {turns?.length === 0 && <p className="ui-field-hint">No prompts yet.</p>}
      {turns?.length > 0 && (
        <ol className="driver-turns" aria-label="Turns">
          {turns.map(turn => (
            <li key={turn.seq} data-seq={turn.seq}>
              <span className="driver-turn-number">{turn.seq}</span>
              <div>
                <p className="driver-text">{textOf(turn)}</p>
                <p className="driver-text driver-reason">{turn.reason}</p>
              </div>
              {labelOf(turn) !== undefined && <span className="driver-turn-status" data-testid="turn-status" data-status={turn.status}>{labelOf(turn)}</span>}
            </li>
          ))}
        </ol>
      )}
      <p className="ui-field-hint">A driver may approve what your objective names, once it is verified, and asks you about anything else, such as a deletion or a payment. That is an instruction, not a lock. Switching off cannot take back input that was already sent.</p>
    </DriverDialog>
  );
}
