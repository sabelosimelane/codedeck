// The run's result view and the Objectives section over the real routes, collector, stores and a SQLite
// file. What they show is worked out again here from the raw quality_events rows, never from the projection.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MINUTE, at, close, finishRun, linkFinding, restart, runStep, scriptTurns, startRun, startStage,
} from '../../../../../server/__tests__/helpers/objective-journey.js';
import ObjectivePerformance from '../../pipelines/builder/ObjectivePerformance.jsx';
import { Results } from '../../pipelines/builder/WorkflowPerformance.jsx';
import { ToastProvider } from '../../ToastContext';
import RunObjectivePanel from '../RunObjectivePanel.jsx';

const realFetch = globalThis.fetch;
let stage;
let refused;

/** The browser's fetch: it adds the headers a page of the same origin sends. jsdom's AbortSignal is not Node's, so an abort is raced. */
async function forward(url, { signal, headers, ...options } = {}) {
  signal?.throwIfAborted();
  const aborted = new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  const sent = realFetch(new URL(url, stage.url), { ...options, headers: { ...headers, origin: stage.url, 'sec-fetch-site': 'same-origin' } });
  const response = await Promise.race([sent, aborted]);
  if (!response.ok) refused.push(`${options.method ?? 'GET'} ${url} ${response.status}`);
  return response;
}

beforeEach(async () => {
  refused = [];
  stage = await startStage();
  vi.stubGlobal('fetch', vi.fn(forward));
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await close(stage);
  expect(refused).toEqual([]);
  expect(stage.warnings).toEqual([]);
});

// --- The runs ---

/** Two members build from 0 to 6 and from 0 to 4 at the same time, then one agent verifies from 6 to 8. */
async function delivered({ minute = 0, input, turns = [{ member: 'm1', from: minute, to: minute + 6 }, { member: 'm2', from: minute, to: minute + 4 }] } = {}) {
  const runId = startRun(stage, { minute, ...(input ? { input } : {}) });
  runStep(stage, runId, 0, minute);
  scriptTurns(stage, runId, turns);
  runStep(stage, runId, 1, minute + 6);
  finishRun(stage, runId, minute + 8);
  await stage.collector.sync(runId);
  return runId;
}
/** One member for three minutes, and nothing delivered. */
async function failed() {
  const runId = startRun(stage, { minute: 1 });
  runStep(stage, runId, 0, 1);
  scriptTurns(stage, runId, [{ member: 'm1', from: 1, to: 4 }]);
  finishRun(stage, runId, 4, { status: null });
  await stage.collector.sync(runId);
  return runId;
}

// --- The figures, from the stored events alone ---

function union(intervals) {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

function fromEvents(...runIds) {
  const rows = stage.db.prepare('SELECT run_id, kind, body, created_at FROM quality_events ORDER BY created_at, seq').all()
    .filter(row => runIds.includes(row.run_id)).map(row => ({ ...row, body: JSON.parse(row.body) }));
  const of = kind => rows.filter(row => row.kind === kind);
  const turns = new Map();
  const replaced = new Set();
  const withMembers = new Set();
  for (const { run_id: runId, body } of of('measurement')) {
    const key = `${runId} ${body.sourceId}`;
    turns.set(key, { ...turns.get(key), [body.phase]: body, runId });
    if (body.supersedes) replaced.add(`${runId} ${body.supersedes}`);
    if (body.source === 'member') withMembers.add(`${runId} ${body.stepIndex} ${body.attempt}`);
  }
  // The step the members worked in is no work of its own.
  const counted = [...turns].filter(([key, { runId, opened, closed }]) => {
    const { container, stepIndex, attempt } = closed ?? opened;
    return !replaced.has(key) && !(container && withMembers.has(`${runId} ${stepIndex} ${attempt}`));
  }).map(([, turn]) => turn);
  const ended = counted.filter(turn => turn.closed);
  const interval = ({ closed }) => [Date.parse(closed.startedAt), Date.parse(closed.endedAt)];
  const agents = Map.groupBy(ended, ({ runId, closed }) => (closed.source === 'member' ? `${closed.boardId} ${closed.memberId}` : runId));
  const closure = of('closure').find(row => row.run_id === runIds[0]);
  const intake = of('objective').find(row => row.run_id === runIds[0]).body;
  return {
    agentMs: [...agents.values()].reduce((sum, own) => sum + union(own.map(interval)), 0),
    activeMs: union(ended.map(interval)),
    wallMs: closure ? Date.parse(closure.created_at) - Date.parse(intake.registeredAt) : null,
    observed: ended.length,
    eligible: counted.length,
    open: counted.filter(turn => !turn.closed).map(turn => turn.opened.sourceId),
    tokens: ended.reduce((sum, { closed }) => sum + (closed.usage?.input ?? 0) + (closed.usage?.output ?? 0), 0),
    required: intake.criteria.length,
    decisions: of('acceptance').map(({ body }) => [body.decision, body.reason]),
  };
}

const time = ms => `${Math.floor(ms / MINUTE)}m ${(ms % MINUTE) / 1000}s`;

// --- The screen ---

const panel = () => screen.getByRole('region', { name: 'Objective result' });
const result = id => within(panel()).getByTestId(id).textContent;
const press = name => fireEvent.click(within(panel()).getByRole('button', { name }));
const objectives = () => within(screen.getByRole('region', { name: 'Objectives' }));
const ratio = () => objectives().getByTestId('objective-ratio').textContent;
const metric = label => objectives().getByText(label, { selector: 'dt' }).nextElementSibling.textContent;

async function open(runId) {
  cleanup();
  render(<ToastProvider>
    <RunObjectivePanel runId={runId} updatedAt="t1" />
    <ObjectivePerformance Results={Results} workflowId="" purpose="" />
  </ToastProvider>);
  fireEvent.click(objectives().getByRole('button', { name: 'Objectives' }));
  await within(panel()).findByTestId('objective-verified');
  await objectives().findByTestId('objective-ratio');
}
/** The same after the page is loaded again over a backend that opened the file again. */
async function reopen(runId) {
  cleanup();
  await restart(stage);
  await open(runId);
}

/** The panel of a run whose objective spans these runs says what the events say. */
function expectPanel(...runIds) {
  const raw = fromEvents(...runIds);
  const partial = raw.observed < raw.eligible ? `, incomplete (${raw.observed} of ${raw.eligible} turns)` : '';
  const shown = panel().textContent;
  expect(shown).toContain(`Agent time: ${time(raw.agentMs)}${partial}Wall`);
  expect(shown).toContain(`Active time: ${time(raw.activeMs)}${partial}Waiting`);
  expect(shown).toContain(`Wall time: ${time(raw.wallMs)}Active`);
  expect(shown).toContain(`Items: ${raw.required} required · ${raw.required} verified · 0 missed · 0 unverified`);
  // No turn reports every counter here; what was counted is shown all the same.
  expect(shown).toContain(`Tokens: ${raw.tokens}, incomplete (0 of ${raw.eligible} turns)`);
  expect(shown).toContain(`Cost: Not recorded (0 of ${raw.eligible} turns)`);
  expect(shown.includes('Incomplete: some of this objective was not measured.')).toBe(raw.open.length > 0);
  return raw;
}
/** The section's sums are those of the events of every objective, each given as the list of its runs. */
function expectCohort(...families) {
  const all = families.map(runIds => fromEvents(...runIds));
  const sum = field => all.reduce((total, raw) => total + raw[field], 0);
  expect(objectives().getByTestId('objective-eligible').textContent).toBe(String(families.length));
  expect(metric('Observed active minutes')).toBe(String(sum('activeMs') / MINUTE));
  expect(metric('Timing coverage')).toBe(`${sum('observed')} / ${sum('eligible')}`);
  expect(metric('Observed tokens')).toBe(sum('tokens').toLocaleString());
  expect(metric('Owner accepted')).toBe(String(all.filter(raw => raw.decisions.at(-1)?.[0] === 'accepted').length));
  expect(metric('Owner withdrawn')).toBe(String(all.filter(raw => raw.decisions.at(-1)?.[0] === 'withdrawn').length));
  expect(ratio()).toMatch(new RegExp(`(^|\\D)${sum('agentMs') / MINUTE}(\\.0)? agent-minutes ÷`));
  return all;
}

describe('adaptive-accounting through the result view and the Objectives section', () => {
  it('shows 15.0 agent-minutes for the one accepted objective of two, the same after a reload and a reopened database', async () => {
    const first = await delivered();
    const second = await failed();
    await open(first);
    expect(result('objective-verified')).toBe('Verification: Verified');
    expect(result('objective-accepted')).toBe('Owner acceptance: Not recorded');
    expect(result('objective-reopened')).toBe('Reopened: no confirmed reopening');

    press('Accept result');
    await screen.findByText('Result accepted');
    await waitFor(() => expect(result('objective-accepted')).toBe('Owner acceptance: Accepted'));

    const check = () => {
      expect(expectPanel(first)).toMatchObject({ agentMs: 12 * MINUTE, activeMs: 8 * MINUTE, wallMs: 8 * MINUTE, decisions: [['accepted', null]] });
      expect(result('objective-accepted')).toBe('Owner acceptance: Accepted');
      expectCohort([first], [second]);
      expect(ratio()).toMatch(/^15(\.0)? agent-minutes per accepted objective15(\.0)? agent-minutes ÷ 1 qualifying objective$/);
      expect(metric('Verified')).toBe('1');
      expect(metric('Unsuccessful')).toBe('1');
      expect(metric('Owner acceptance not recorded')).toBe('1');
    };
    await open(first);
    check();
    await reopen(first);
    check();
  });

  it('shows an interval that never ended as incomplete and gives no ratio, also after the database is reopened', async () => {
    const runId = await delivered({ turns: [{ member: 'm1', from: 0, to: 6 }, { member: 'm2', from: 0, to: null }] });
    const check = () => {
      const raw = expectPanel(runId);
      expect(raw).toMatchObject({ agentMs: 8 * MINUTE, observed: 2, eligible: 3 });
      expect(raw.open).toHaveLength(1);
      const gaps = within(within(panel()).getByRole('list', { name: 'Data gaps' })).getAllByRole('listitem').map(item => item.textContent);
      expect(gaps.filter(gap => gap.includes('endedAt') && gap.includes(raw.open[0]))).toHaveLength(1);
      expectCohort([runId]);
      expect(ratio()).toMatch(/^Incomplete\./);
      expect(ratio()).not.toContain('per accepted objective');
    };
    await open(runId);
    check();
    await reopen(runId);
    check();
  });

  it('takes an acceptance back with its reason and records it again', async () => {
    const runId = await delivered();
    await open(runId);
    press('Accept result');
    const reason = await within(panel()).findByRole('textbox', { name: 'Reason for withdrawal' });
    const withdraw = () => within(panel()).getByRole('button', { name: 'Withdraw acceptance' });
    await waitFor(() => expect(reason.disabled).toBe(false));
    expect(withdraw().disabled).toBe(true);
    fireEvent.change(reason, { target: { value: 'The total is missing' } });
    fireEvent.click(withdraw());
    await screen.findByText('Acceptance withdrawn');
    await waitFor(() => expect(result('objective-accepted')).toBe('Owner acceptance: Withdrawn · The total is missing'));

    await reopen(runId);
    expect(result('objective-accepted')).toBe('Owner acceptance: Withdrawn · The total is missing');
    expect(result('objective-verified')).toBe('Verification: Verified');
    expectPanel(runId);
    expectCohort([runId]);
    expect(ratio()).toMatch(/^Undefined\..*÷ 0 qualifying objectives$/);

    press('Accept result');
    await waitFor(() => expect(result('objective-accepted')).toBe('Owner acceptance: Accepted'));
    await open(runId);
    expectCohort([runId]);
    expect(ratio()).toMatch(/^12(\.0)? agent-minutes per accepted objective/);
    expect(fromEvents(runId).decisions).toEqual([['accepted', null], ['withdrawn', 'The total is missing'], ['accepted', null]]);
  });

  it('counts a later correction in the objective it reopens, until the finding is retracted', async () => {
    const origin = await delivered();
    const correction = await delivered({ minute: 60, input: `Correct what run ${origin} delivered` });
    linkFinding(stage, origin, correction, 'propose', 0, 70);
    await open(origin);
    expect(result('objective-reopened')).toBe('Reopened: no confirmed reopening');
    expectCohort([origin], [correction]);

    linkFinding(stage, origin, correction, 'confirm', 1, 71);
    await reopen(origin);
    const link = stage.db.prepare("SELECT source_run, created_at FROM quality_links WHERE status = 'confirmed'").get();
    expect(link.created_at).toBe(at(71));
    expect(result('objective-reopened')).toBe(`Reopened: 1 confirmed reopening (high, run ${link.source_run}, ${link.created_at.slice(0, 10)})`);
    expect(result('objective-verified')).toBe('Verification: Verified');
    expect(expectPanel(origin, correction).agentMs).toBe(24 * MINUTE);
    expectCohort([origin, correction]);
    expect(metric('Reopened')).toBe('1');
    expect(ratio()).toMatch(/^Undefined\./);

    linkFinding(stage, origin, correction, 'retract', 2, 72);
    await reopen(origin);
    expect(result('objective-reopened')).toBe('Reopened: no confirmed reopening');
    expectPanel(origin);
    expectCohort([origin], [correction]);
    expect(metric('Reopened')).toBe('0');
    expect(ratio()).toMatch(/^12(\.0)? agent-minutes per accepted objective24(\.0)? agent-minutes ÷ 2 qualifying objectives$/);
  });
});
