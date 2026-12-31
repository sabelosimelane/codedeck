import React from 'react';
import { Button, Note, SegmentedControl } from '../ui/index.jsx';
import { DRIVER_STOP_LABELS, INPUT_LEFT_WARNING } from '../../../../shared/terminal-driver.mjs';
import { DRIVER_PAUSES, driverAttention, readDriverQuestion } from '../../../../shared/driver-attention.mjs';
import { decisionSeq } from '../../hooks/useTerminalDrivers.js';
import { ReplyComposer } from '../ToastContext.jsx';
import DriverChat from './DriverChat.jsx';
import DriverDialog from './DriverDialog.jsx';

const ACTIVITIES = {
  waiting_for_agent: 'Driving: waiting for the agent',
  deciding: 'Driving: deciding',
  sending: 'Driving: sending a prompt',
  launching: 'Driving: opening a worker',
  blocked: 'Blocked: needs you',
};
const TASK_STOPS = {
  owner: 'Switched off',
  end_state_reached: 'End state reached',
  session_ended: 'A worker terminal ended',
  driver_failed: 'Driver failed',
  task_ended: 'The task ended',
};
const TASK_ACTIONS = {
  open_worker: role => `Opened the ${role}`,
  close_worker: role => `Closed the ${role}`,
  accept_review: () => 'Review accepted',
  done: () => 'End state reached',
};
// An `ask_owner` turn without words is from a driver that ended with its question.
const CLOSINGS = { ask_owner: 'Handed back to you', done: 'End state reached' };
// A prompt that was sent needs no label; the other three must not be mistaken for one.
const STATUSES = { pending: 'Pending', unconfirmed: 'Unconfirmed', not_accepted: 'Not accepted' };

const textOf = turn => (turn.action === 'prompt' ? turn.prompt : turn.message ?? CLOSINGS[turn.action] ?? TASK_ACTIONS[turn.action]?.(turn.role) ?? turn.action);
const taskQuestionSeq = ({ driver, turns, turnsError }) => {
  if (turnsError !== null || driver.activity !== 'blocked' || typeof driver.message !== 'string' || driver.message === '') return null;
  const last = turns?.at(-1);
  if (last?.action !== 'ask_owner' || last.message !== driver.message || last.seq !== driver.questionSeq) return null;
  return last.seq;
};
const taskAsk = (driver, turns) => {
  const parsed = readDriverQuestion(driver.message);
  if (parsed) return parsed;
  if (typeof driver.message !== 'string' || driver.message === '') return null;
  const last = turns?.at(-1);
  return {
    message: driver.message,
    reason: last?.action === 'ask_owner' && last.message === driver.message ? last.reason : null,
    recommendation: 'Reply here to continue the run.',
  };
};
const HISTORY_LABELS = { decision: 'Asked you', delivery: 'Delivery issue', paused: 'Paused' };
function labelOf(driver, turn) {
  if (turn.message === null) return STATUSES[turn.status];
  return HISTORY_LABELS[driverAttention({ ...driver, activity: 'blocked', message: turn.message })];
}

function OwnerDecision({ question, children }) {
  return (
    <section className="driver-review driver-decision" aria-label="Your decision">
      <p className="driver-text" data-testid="driver-message">{question.message}</p>
      {question.reason && (
        <div>
          <h3>Why it matters</h3>
          <p className="driver-text">{question.reason}</p>
        </div>
      )}
      {question.recommendation && (
        <div className="driver-message">
          <h3>Recommendation</h3>
          <p className="driver-text">{question.recommendation}</p>
        </div>
      )}
      {children}
    </section>
  );
}

// A failed delivery creates two turns. Only the latest pair can be the current
// pause. Polling can retain older turns or read a newer history than the driver.
function deliveryToReview(driver, turns) {
  const question = turns?.at(-1);
  const prompt = turns?.at(-2);
  if (question?.action !== 'ask_owner' || question.seq !== driver.questionSeq || question.message !== driver.message || prompt?.action !== 'prompt') return null;
  if (!['unconfirmed', 'not_accepted'].includes(prompt.status)) return null;
  if (turns.filter(turn => turn.action === 'prompt').length !== driver.promptsSent) return null;
  return { prompt, question, retained: prompt.status === 'not_accepted' && question.message === DRIVER_PAUSES.grokDraft };
}

function PromptReview({ prompt, question, retained }) {
  const label = `Prompt from turn ${prompt.seq}`;
  const submitted = prompt.status === 'not_accepted';
  const reason = question.reason === 'The prompt may still stand in the terminal'
    ? 'The driver couldn’t verify delivery. Some or all of this prompt may still be in the input box.'
    : question.reason;
  const timeout = 'The driver already pressed Enter but saw no response within 30 seconds.';
  return (
    <div className="driver-review">
      <p className="driver-text" data-testid="driver-message">{retained ? question.message : submitted ? timeout : reason}</p>
      <section className="driver-message" aria-label={label}>
        <h3>{label}</h3>
        <p className="driver-text">{prompt.prompt}</p>
      </section>
      {submitted
        ? <p>{retained
          ? 'The driver already pressed Enter. Check the latest output and compare the terminal draft with this prompt. Don’t paste the prompt again.'
          : 'Check the latest output and any open dialog before deciding whether to retry.'}</p>
        : <>
          <p>If the draft matches and you want to send it, press Enter once. Edit any differences first.</p>
          <p>If the input is empty, check the latest output. If the agent already received the prompt, don’t send it again.</p>
        </>}
      <p>After you submit a prompt in CodeDeck, the driver resumes when the agent starts working.</p>
    </div>
  );
}

function ReviewHistory({ count, children }) {
  const [open, setOpen] = React.useState(false);
  return <>
    <Button variant="link" className="driver-history-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      Turn history ({count})
    </Button>
    {open && children}
  </>;
}

const VIEWS = [{ value: 'record', label: 'Record' }, { value: 'chat', label: 'Chat' }];

/** What one driver was asked to do, what it did and why it ended. `record` is `{ driver, turns, turnsError }`. */
export default function DriverPanel({ title, record, stale, stopping, busy, onReply, onStop, onDriveAgain, onClose, run = null, chat = null }) {
  const { driver, turns, turnsError } = record;
  const task = run !== null;
  const [view, setView] = React.useState('record');
  // Read when it is first opened, and kept from then on: an unsent question or reply must survive a look at the other view.
  const [chatOpened, setChatOpened] = React.useState(false);
  const show = next => { setView(next); if (next === 'chat') setChatOpened(true); };
  const stopped = driver.state === 'stopped';
  const blocked = driver.activity === 'blocked';
  const actionable = blocked && (task || driver.currentTerminal) && !stopping && stale === null;
  const review = !task && actionable && turnsError === null ? deliveryToReview(driver, turns) : null;
  const attention = driverAttention(driver);
  const question = attention === 'decision' && (task ? taskAsk(driver, turns) : readDriverQuestion(driver.message));
  const seq = question && actionable && onReply ? (task ? taskQuestionSeq(record) : decisionSeq(record)) : null;
  const states = { decision: question ? 'Needs you' : ACTIVITIES.blocked, delivery: 'Delivery issue', paused: 'Driver paused' };
  const stopLabel = task ? TASK_STOPS[driver.stopReason] ?? driver.stopReason : DRIVER_STOP_LABELS[driver.stopReason];
  const waiting = task && driver.activity === 'waiting_for_agent' ? 'Driving: waiting for a worker' : ACTIVITIES[driver.activity];
  const state = stopped ? `Stopped: ${stopLabel}` : blocked ? states[attention] : waiting;
  // The owner is asked about such a prompt in the next turn. Once the driver went on from there, they have looked.
  const inputLeft = (stopped || blocked) && turns?.slice(-2).some(turn => turn.status === 'unconfirmed');
  const history = turns?.length > 0 && (
    <ol className="driver-turns" aria-label="Turns">
      {turns.map(turn => (
        <li key={turn.seq} data-seq={turn.seq}>
          <span className="driver-turn-number">{turn.seq}</span>
          <div>
            <p className="driver-text">{textOf(turn)}</p>
            {!(turn.message && readDriverQuestion(turn.message)) && <p className="driver-text driver-reason">{turn.reason}</p>}
          </div>
          {(task ? turn.role ?? turn.action : labelOf(driver, turn)) !== undefined && <span className="driver-turn-status" data-testid="turn-status" data-status={turn.status}>{task ? turn.role ?? turn.action : labelOf(driver, turn)}</span>}
        </li>
      ))}
    </ol>
  );
  return (
    <DriverDialog title={`Driver — ${title}`} onClose={onClose} width={680}
      footer={stopped
        ? <Button variant="primary" onClick={onDriveAgain} disabled={busy}>Drive again</Button>
        : <>
          <Button variant="danger" className="driver-switch-off" onClick={onStop} disabled={stopping}>{stopping ? 'Switching off…' : 'Switch off'}</Button>
          {!task && review && <Button variant="primary" onClick={onClose}>Review in terminal</Button>}
          {!task && question && actionable && <Button variant="primary" onClick={onClose}>Answer in terminal</Button>}
        </>}>
      <div className="driver-panel" data-view={view}>
      <div className="driver-panel-bar">
        <p className="driver-state" data-testid="driver-state" data-attention={attention} data-state={blocked ? 'blocked' : driver.state}>
          {review ? (review.retained || review.prompt.status === 'unconfirmed' ? 'Review the draft in the terminal' : 'Check whether the agent started') : state}
        </p>
        <SegmentedControl label="Driver view" value={view} onChange={show} options={VIEWS} />
      </div>
      {stale !== null && <Note tone="warning" role="status">{`This may be out of date: ${stale}`}</Note>}
      {chatOpened && <div className="driver-view" hidden={view !== 'chat'}><DriverChat key={driver.id} driver={driver} visible={view === 'chat'} chat={chat ?? undefined} /></div>}
      <div className="driver-view" hidden={view !== 'record'}>
      {review ? <PromptReview {...review} /> : question ? (
        <OwnerDecision question={question}>
          {seq === null ? actionable && !task && <p>Answer in the terminal. Opening it sends nothing.</p> : <ReplyComposer key={`${driver.id}:${seq}`} reply={answer => onReply(driver, seq, answer)} />}
        </OwnerDecision>
      ) : <>
        {driver.message !== null && <p className="driver-text driver-message" data-testid="driver-message">{driver.message}</p>}
        {!task && attention === 'decision' && actionable && !inputLeft && <p className="ui-field-hint">Answer in the terminal. The driver goes on when the agent works again.</p>}
        {inputLeft && <Note tone="warning">{INPUT_LEFT_WARNING}</Note>}
      </>}
      <dl className="driver-facts">
        {task && <><dt>Workflow</dt><dd>Defect fix</dd></>}
        <dt>{task ? 'Bug' : 'Objective'}</dt><dd className="driver-text" data-testid="driver-objective">{driver.objective}</dd>
        <dt>{task ? 'Driver' : 'Agent'}</dt><dd>{driver.agentName}</dd>
        <dt>Effort</dt><dd>{driver.effort ?? 'CLI default'}</dd>
        <dt>Count</dt><dd>{`${driver.promptsSent} of ${driver.promptCap} prompts`}</dd>
        {task && <><dt>Review</dt><dd>{run.reviewAccepted ? 'Accepted' : 'Not accepted yet'}</dd></>}
      </dl>
      {task && (
        <ul className="driver-turns" aria-label="Workers">
          {run.workers.map(worker => (
            <li key={worker.role}>
              <span className="driver-turn-number">{worker.role}</span>
              <div>
                <p className="driver-text">{`${worker.agentName} · ${worker.effort ?? 'CLI default'}`}</p>
                <p className="driver-text driver-reason">{worker.status}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {turnsError !== null && <Note tone="danger" role="alert">{`${task ? 'The record' : 'The prompts'} could not be read: ${turnsError}`}</Note>}
      {turns?.length === 0 && <p className="ui-field-hint">{task ? 'No actions yet.' : 'No prompts yet.'}</p>}
      {(review || question) && history ? <ReviewHistory key={turns.at(-1).seq} count={turns.length}>{history}</ReviewHistory> : history}
      <p className="ui-field-hint">{task
        ? 'The driver follows Defect fix on this task. Switching off cannot take back input that was already sent.'
        : 'The driver is instructed to ask before high-stakes actions. The model can miss a risk. Switching off cannot take back input that was already sent.'}</p>
      </div>
      </div>
    </DriverDialog>
  );
}
