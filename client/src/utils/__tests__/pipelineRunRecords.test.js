import { describe, expect, it } from 'vitest';
import { parseAnswerPage as parseAnswers, parseDecision, parseDecisionPage, parseInputRequest, parseRun, parseRunAutonomy, parseNotePage } from '../pipelineRunRecords';
import { validRun } from './pipelineRunFixture';
it('accepts the complete run response', () => { expect(parseRun(validRun())).toEqual(validRun()); });
it('checks the optional boolean development preference on both run projections', () => {
  for (const parse of [parseRun, parseRunAutonomy]) {
    for (const developmentOptOut of [true, false]) expect(() => parse({ ...validRun(), developmentOptOut })).not.toThrow();
    for (const developmentOptOut of [null, undefined, 0, 'true']) {
      expect(() => parse({ ...validRun(), developmentOptOut })).toThrow('developmentOptOut');
    }
  }
});
it('checks the planned checks on both run projections', () => {
  const checks = { everyPhases: 3, verifyRepairs: true, builtSinceCheck: 2, nextKind: 'planned' };
  for (const parse of [parseRun, parseRunAutonomy]) {
    for (const nextKind of ['planned', 'recheck', 'final', null]) expect(() => parse({ ...validRun(), checks: { ...checks, nextKind } })).not.toThrow();
    for (const [field, value] of [['everyPhases', 0], ['everyPhases', 21], ['verifyRepairs', null], ['builtSinceCheck', -1], ['builtSinceCheck', undefined], ['nextKind', 'later'], ['nextKind', undefined]]) {
      expect(() => parse({ ...validRun(), checks: { ...checks, [field]: value } })).toThrow(`checks.${field}`);
    }
    expect(() => parse({ ...validRun(), checks: null })).toThrow('checks');
  }
});
it('checks optional saved agent identities and queued names in both run projections', () => {
  const run = validRun();
  const id = 'c410a1b2-3456-4789-8abc-def012345678';
  run.steps[0] = { ...run.steps[0], agentId: id, nextAgentId: id, nextAgentName: 'Replacement' };
  expect(parseRun(run)).toEqual(run);
  for (const [field, value] of [['agentId', null], ['nextAgentId', 'invalid'], ['nextAgentName', '']]) {
    const bad = { ...run, steps: [{ ...run.steps[0], [field]: value }] };
    expect(() => parseRun(bad)).toThrow(field);
    expect(() => parseRunAutonomy(bad)).toThrow(field);
  }
});
it('validates both current and queued public role fallback records', () => {
  const run = validRun();
  const id = 'c410a1b2-3456-4789-8abc-def012345678';
  const fallback = { id, name: 'Second', agentRevision: 2 };
  run.steps[0] = {
    ...run.steps[0], kind: 'node', agentSource: 'team', fallbackAgent: fallback,
    nextAgentId: id, nextAgentName: 'Queued', nextAgentSource: 'team', nextFallbackAgent: fallback,
  };
  expect(parseRun(run)).toEqual(run);
  for (const [field, value, invalid] of [
    ['agentSource', null, 'agentSource'],
    ['nextAgentSource', 'trial', 'nextFallbackAgent'],
    ['fallbackAgent', null, 'fallbackAgent'],
    ['fallbackAgent', { ...fallback, id: 'bad' }, 'fallbackAgent.id'],
    ['fallbackAgent', { ...fallback, name: '\nSecond' }, 'fallbackAgent.name'],
    ['nextFallbackAgent', { ...fallback, agentRevision: 0 }, 'nextFallbackAgent.agentRevision'],
    ['fallbackAgent', { ...fallback, launchCommand: 'hidden' }, 'fallbackAgent'],
  ]) {
    const bad = { ...run, steps: [{ ...run.steps[0], [field]: value }] };
    expect(() => parseRun(bad)).toThrow(invalid);
    expect(() => parseRunAutonomy(bad)).toThrow(invalid);
  }
});
it('accepts no_progress on a stopped run and rejects an unknown reason', () => {
  const run = validRun(); run.status = 'stopped'; run.stopReason = 'no_progress'; run.steps[0].status = 'stopped'; run.finishedAt = '2026-11-13T12:00:00.000Z';
  for (const testWarning of [null, '', 12, 'x'.repeat(1201)]) expect(()=>parseRun({...run,testWarning})).toThrow('testWarning');
  for (const repairEscalated of [false, 1, null]) expect(()=>parseRun({...run,repairEscalated})).toThrow('repairEscalated');
  expect(()=>parseRun({...validRun(),repairEscalated:true})).toThrow('repairEscalated');
  expect(parseRun({...run,repairEscalated:true,testWarning:'Investigate unit'}).repairEscalated).toBe(true);
  expect(parseRun(run).stopReason).toBe('no_progress');
  expect(parseRun({ ...run, stopReason: 'active_time_budget' }).stopReason).toBe('active_time_budget');
  expect(() => parseRun({ ...run, stopReason: 'mystery' })).toThrow('stopReason');
});
it('accepts the checks a stopped step waits on the owner for and rejects a malformed list', () => {
  const run = validRun(); run.status = 'stopped'; run.stopReason = 'no_progress'; run.steps[0].status = 'stopped'; run.finishedAt = '2026-11-13T12:00:00.000Z';
  const withChecks = ownerChecks => ({ ...run, steps: [{ ...run.steps[0], ownerChecks }, ...run.steps.slice(1)] });
  expect(parseRun(withChecks(['req-1', 'suite.slow'])).steps[0].ownerChecks).toEqual(['req-1', 'suite.slow']);
  expect(parseRun(run).steps[0].ownerChecks).toBeUndefined();
  for (const bad of [[], 'req-1', [''], [7], ['a', 'a'], null]) {
    expect(() => parseRun(withChecks(bad))).toThrow('ownerChecks');
  }
});
it('accepts the checks a finished run leaves for the owner and rejects a malformed list', () => {
  const run = validRun(); run.status = 'complete'; run.steps[0].status = 'complete'; run.finishedAt = '2026-11-13T12:00:00.000Z';
  const check = { id: 'export.printer', label: 'Print the label', reason: 'No printer on this machine' };
  expect(parseRun({ ...run, afterRunChecks: [check] }).afterRunChecks).toEqual([check]);
  // An older backend does not send the list.
  expect(parseRun(run).afterRunChecks).toBeUndefined();
  for (const bad of [[], null, 'x', [null], [{ ...check, id: '' }], [{ ...check, label: ' ' }], [{ ...check, reason: 7 }], [check, check]]) {
    expect(() => parseRun({ ...run, afterRunChecks: bad })).toThrow('afterRunChecks');
  }
  expect(() => parseRun({ ...validRun(), afterRunChecks: [check] })).toThrow('afterRunChecks');
});
it('accepts a finish action from a backend that sends it and rejects one that is not true or false', () => {
  const run = validRun();
  expect(parseRun(run).actions.finish).toBeUndefined();
  expect(parseRun({ ...run, actions: { ...run.actions, finish: false } }).actions.finish).toBe(false);
  for (const bad of ['yes', 1, null]) expect(() => parseRun({ ...run, actions: { ...run.actions, finish: bad } })).toThrow('actions.finish');
});
it('validates approval request and action fields', () => {
  const run = validRun();
  run.status = 'awaiting_approval';
  run.steps[0].status = 'awaiting_approval';
  run.approvalRequest = { stepIndex: 0, stepName: 'Setup', note: null };
  run.actions.approve = true;
  run.actions.sendBack = true;
  expect(parseRun(run)).toEqual(run);
  for (const [field, value] of [['stepIndex', -1], ['stepName', null], ['note', {}]]) {
    expect(() => parseRun({ ...run, approvalRequest: { ...run.approvalRequest, [field]: value } })).toThrow(`approvalRequest.${field}`);
  }
  expect(() => parseRun({ ...run, approvalRequest: null })).toThrow('approvalRequest');
  expect(() => parseRun({ ...run, actions: { ...run.actions, approve: false } })).toThrow('actions.approve');
  expect(() => parseRun({ ...run, actions: { ...run.actions, sendBack: false } })).toThrow('actions.sendBack');
});
it('validates run notes paths and latest status', () => {
  const run = validRun();
  run.notesDir = '.codedeck/runs/abcdef12';
  run.steps[0].notePath = null;
  expect(parseRun(run)).toEqual(run);
  run.steps[0].notePath = `${run.notesDir}/00-setup.md`;
  expect(() => parseRun(run)).toThrow('notePath');
  run.notesDir = '../bad';
  expect(() => parseRun(run)).toThrow('notesDir');
});
it('checks notes consistency in the lightweight runs-bar parser', () => {
  const run = validRun();
  run.notesDir = '.codedeck/runs/abcdef12';
  run.steps[0].kind = 'node';
  expect(() => parseRunAutonomy(run)).toThrow('notePath');
});
it('parses notes pages and rejects malformed note fields', () => {
  const note = { id: 1, stepIndex: 1, stepName: 'Build', attempt: 1, pass: 1, status: 'written', summary: 'Done', content: '# Done', createdAt: '2026-11-13T12:00:00.000Z' };
  const page = { data: [note], page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false } };
  expect(parseNotePage(page).notes).toEqual([note]);
  expect(() => parseNotePage({ ...page, data: [{ ...note, attempt: null }] })).toThrow('attempt');
});
it.each([
  ['id', 0], ['stepIndex', -1], ['stepName', ''], ['attempt', 0], ['pass', 0],
  ['status', 'bad'], ['summary', null], ['content', null], ['createdAt', 'bad'],
])('rejects invalid note %s', (field, bad) => {
  const note = { id: 1, stepIndex: 1, stepName: 'Build', attempt: 1, pass: 1, status: 'written', summary: 'Done', content: '# Done', createdAt: '2026-11-13T12:00:00.000Z' };
  expect(() => parseNotePage({ data: [{ ...note, [field]: bad }], page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false } })).toThrow(field);
});
it('validates every progress field and status combination', () => {
  const phase = { number: 3, position: 3, title: 'Review', tasksDone: 0, tasksTotal: 11 };
  const good = { file: 'docs/todo.md', status: 'in_progress', phaseCount: 9, phase };
  expect(parseRun({ ...validRun(), progress: good }).progress).toEqual(good);
  for (const [field, bad] of [
    ['file', { ...good, file: '' }], ['status', { ...good, status: 'bad' }],
    ['phaseCount', { ...good, phaseCount: 0 }], ['phase.number', { ...good, phase: { ...phase, number: -1 } }],
    ['phase.position', { ...good, phase: { ...phase, position: undefined } }], ['phase.position', { ...good, phase: { ...phase, position: 0 } }],
    ['phase.position', { ...good, phase: { ...phase, position: 10 } }],
    ['phase.title', { ...good, phase: { ...phase, title: 1 } }],
    ['phase.tasksDone', { ...good, phase: { ...phase, tasksDone: 12 } }],
    ['phase.tasksTotal', { ...good, phase: { ...phase, tasksTotal: -1 } }],
    ['phase', { ...good, status: 'all_done' }],
  ]) expect(() => parseRun({ ...validRun(), progress: bad })).toThrow(field);
  expect(() => parseRun({ ...validRun(), progress: undefined })).toThrow('progress');
  expect(() => parseRun({ ...validRun(), worktree: { ...validRun().worktree, state: 'removed' }, progress: good })).toThrow('progress');
});
it('normalizes an absent phase list and validates every field of supplied phases', () => {
  const phase = { number: 1, position: 1, title: 'Start', tasksDone: 1, tasksTotal: 2, rounds: null };
  const progress = { file: 'docs/todo.md', status: 'in_progress', phaseCount: 1, phase: { number: 1, position: 1, title: 'Start', tasksDone: 1, tasksTotal: 2 }, phases: [phase] };
  expect(parseRun({ ...validRun(), progress: { ...progress, phases: undefined } }).progress.phases).toBeNull();
  expect(parseRun({ ...validRun(), progress }).progress.phases).toEqual([phase]);
  for (const [field, phases] of [
    ['phases', {}], ['phases', []], ['number', [{ ...phase, number: -1 }]],
    ['position', [{ ...phase, position: 2 }]], ['title', [{ ...phase, title: null }]],
    ['tasksDone', [{ ...phase, tasksDone: -1 }]], ['tasksTotal', [{ ...phase, tasksTotal: -1 }]],
    ['rounds', [{ ...phase, rounds: 0 }]],
  ]) expect(() => parseRun({ ...validRun(), progress: { ...progress, phases } })).toThrow(field);
});
const paths = [
 // inheritedSessionIds is checked where the desktop reads open runs (usePipelineRunCounts): the phone shares parseRun with older instances.
 ...Object.keys(validRun()).filter(k => k !== 'inheritedSessionIds'),
 // elapsedMs may be absent: an older backend does not send it (see the test of it below).
 ...Object.keys(validRun().steps[0]).filter(k => k !== 'elapsedMs').map(k => `steps.0.${k}`),
 'steps.0.repeat.mode', 'steps.0.repeat.max',
 ...Object.keys(validRun().worktree).map(k => `worktree.${k}`),
 ...Object.keys(validRun().actions).map(k => `actions.${k}`),
];
it.each(paths)('rejects missing field %s', path => {
  const row = validRun(); const keys = path.split('.'); const field = keys.pop();
  let target = row; for (const key of keys) target = target[key]; delete target[field];
  expect(() => parseRun(row)).toThrow(field);
});
it.each([
 ['id', 'bad'], ['project', ''], ['status', 'unknown'], ['currentStepIndex', 1],
 ['createdAt', 'bad'], ['steps.0.sessionId', 'Other-1'], ['steps.0.priorSessionIds', [null]],
 ['steps.0.repeat.max', 101], ['steps.0.attempt', -1], ['worktree.path', 'relative'],
 ['worktree.baseCommit', 'bad'], ['actions.stop', 'true'], ['stopReason', 'user'],
])('rejects malformed %s', (path, value) => {
 const row = validRun(); const keys = path.split('.'); const field = keys.pop();
 let target = row; for (const key of keys) target = target[key]; target[field] = value;
 expect(() => parseRun(row)).toThrow(field);
});
it.each(['not_created', 'present', 'removed', 'removal_blocked', 'external', 'released'])('accepts worktree state %s', state => {
 const row = validRun(); row.worktree.state = state;
 expect(parseRun(row).worktree.state).toBe(state);
});
it('rejects an unknown worktree state', () => {
 const row = validRun(); row.worktree.state = 'borrowed';
 expect(() => parseRun(row)).toThrow('state');
});
it('requires error details and terminal timestamps', () => {
 expect(() => parseRun({ ...validRun(), status: 'error' })).toThrow('error');
 expect(() => parseRun({ ...validRun(), status: 'complete' })).toThrow('finishedAt');
});
it('supports once steps and nullable pending metadata', () => {
 const row = validRun(); row.steps[0] = { ...row.steps[0], repeat: { mode: 'once' }, sessionId: null, startedAt: null };
 row.worktree.baseCommit = null;
 expect(parseRun(row)).toEqual(row);
 row.steps[0].repeat.max = 1;
 expect(() => parseRun(row)).toThrow('max');
});

const waiting = (inputRequest, answer = inputRequest !== null) => {
  const row = validRun();
  row.status = 'needs_input'; row.steps[0].status = 'needs_input';
  row.inputRequest = inputRequest; row.actions.answer = answer;
  return row;
};
const ASKED = { questions: '1. Which schema?\nRecommended: the existing one.', truncated: false };
it.each([
  ['questions the agent stated', ASKED],
  ['a request without stated questions', { questions: null, truncated: false }],
  ['questions that were cut', { questions: 'q'.repeat(4000), truncated: true }],
  ['a dialog in the terminal', null],
])('accepts a waiting run with %s', (_label, inputRequest) => {
  expect(parseRun(waiting(inputRequest)).inputRequest).toEqual(inputRequest);
  expect(parseInputRequest(waiting(inputRequest))).toEqual(inputRequest);
});
it.each([
  ['inputRequest', 'text'],
  ['inputRequest', []],
  ['inputRequest.questions', { truncated: false }],
  ['inputRequest.questions', { questions: '', truncated: false }],
  ['inputRequest.questions', { questions: 7, truncated: false }],
  ['inputRequest.questions', { questions: 'q'.repeat(4001), truncated: false }],
  ['inputRequest.truncated', { questions: 'One?' }],
  ['inputRequest.truncated', { questions: 'One?', truncated: 'yes' }],
  ['inputRequest.truncated', { questions: null, truncated: true }],
])('rejects a malformed %s', (field, inputRequest) => {
  expect(() => parseRun(waiting(inputRequest))).toThrow(field);
  expect(() => parseInputRequest(waiting(inputRequest))).toThrow(field);
});
it('rejects a request on a run that is not waiting, and a missing one', () => {
  const running = validRun(); running.inputRequest = ASKED;
  expect(() => parseRun(running)).toThrow('inputRequest');
  expect(() => parseInputRequest(running)).toThrow('inputRequest');
  const missing = validRun(); delete missing.inputRequest;
  expect(() => parseInputRequest(missing)).toThrow('inputRequest');
  expect(() => parseInputRequest(null)).toThrow('run');
});
it('requires the answer action to match whether the agent signalled a request', () => {
  expect(() => parseRun(waiting(ASKED, false))).toThrow('actions.answer');
  expect(() => parseRun(waiting(null, true))).toThrow('actions.answer');
  const running = validRun(); running.actions.answer = true;
  expect(() => parseRun(running)).toThrow('actions.answer');
});

// A run without Setup: Develop, then Test which loops back to Develop.
const looping = (repeat = { mode: 'loop_back', toStepIndex: 0, max: 5 }, roundsCompleted = 2) => {
  const row = validRun();
  const develop = { ...row.steps[0], kind: 'node', name: 'Develop', repeat: { mode: 'once' }, status: 'complete', finishedAt: '2026-11-13T12:05:00.000Z' };
  const test = { ...row.steps[0], index: 1, kind: 'node', name: 'Test', repeat, sessionId: 'Alpha-2', roundsCompleted };
  return { ...row, currentStepIndex: 1, agentsDecide: true, decisionCount: 3, steps: [develop, test] };
};
it('accepts a step that loops back, the rounds it completed, and a run whose agents decide', () => {
  expect(parseRun(looping())).toEqual(looping());
  expect(parseRun(looping({ mode: 'loop_back', toStepIndex: 0, max: 1 }, 0)).steps[1].roundsCompleted).toBe(0);
  expect(parseRun(looping({ mode: 'loop_back', toStepIndex: 0, max: 100 }, 99)).steps[1].roundsCompleted).toBe(99);
});
it.each([
  ['steps[1].repeat.toStepIndex', { mode: 'loop_back', toStepIndex: 1, max: 5 }],
  ['steps[1].repeat.toStepIndex', { mode: 'loop_back', toStepIndex: 2, max: 5 }],
  ['steps[1].repeat.toStepIndex', { mode: 'loop_back', toStepIndex: -1, max: 5 }],
  ['steps[1].repeat.toStepIndex', { mode: 'loop_back', toStepIndex: 0.5, max: 5 }],
  ['steps[1].repeat.toStepIndex', { mode: 'loop_back', max: 5 }],
  ['steps[1].repeat.toStepIndex', { mode: 'once', toStepIndex: 0 }],
  ['steps[1].repeat.toStepIndex', { mode: 'until_complete', max: 5, toStepIndex: 0 }],
  ['steps[1].repeat.max', { mode: 'loop_back', toStepIndex: 0 }],
  ['steps[1].repeat.max', { mode: 'loop_back', toStepIndex: 0, max: 0 }],
  ['steps[1].repeat.max', { mode: 'loop_back', toStepIndex: 0, max: 101 }],
  ['steps[1].repeat.mode', { mode: 'forever' }],
])('rejects a malformed %s', (field, repeat) => {
  expect(() => parseRun(looping(repeat, 0))).toThrow(field);
});
it.each([
  ['at its maximum', { mode: 'loop_back', toStepIndex: 0, max: 5 }, 5],
  ['negative', { mode: 'loop_back', toStepIndex: 0, max: 5 }, -1],
  ['fractional', { mode: 'loop_back', toStepIndex: 0, max: 5 }, 1.5],
  ['on a step that does not loop back', { mode: 'until_complete', max: 5 }, 1],
])('rejects completed rounds %s', (_label, repeat, roundsCompleted) => {
  expect(() => parseRun(looping(repeat, roundsCompleted))).toThrow('steps[1].roundsCompleted');
});
it.each([
  ['agentsDecide', 'yes'], ['agentsDecide', null], ['decisionCount', -1], ['decisionCount', 1.5], ['decisionCount', '3'],
])('rejects a malformed %s', (field, value) => {
  expect(() => parseRun({ ...validRun(), [field]: value })).toThrow(field);
});

const decision = (patch = {}) => ({
  id: 4, stepIndex: 1, stepName: 'Test', pass: 2, questions: '1. Run the slow suite?\nRecommended: yes',
  truncated: false, answer: 'Proceed with your recommendations.', createdAt: '2026-11-14T10:00:00.000Z', ...patch,
});
const decisionPage = (data = [decision()], page = {}) => ({
  data, page: { currentPage: 0, size: 50, totalElements: data.length, totalPages: data.length ? 1 : 0, hasNextPage: false, ...page },
});
it('returns every field of a decision and nothing else', () => {
  expect(parseDecision({ ...decision(), extra: 1 })).toEqual(decision());
  expect(parseDecision(decision({ truncated: true, pass: 100, stepIndex: 32 }))).toEqual(decision({ truncated: true, pass: 100, stepIndex: 32 }));
});
it.each([
  ['decision', null], ['decision', []],
  ['id', decision({ id: 0 })], ['id', decision({ id: '4' })], ['id', decision({ id: undefined })],
  ['stepIndex', decision({ stepIndex: -1 })], ['stepIndex', decision({ stepIndex: 33 })],
  ['stepName', decision({ stepName: '' })], ['stepName', decision({ stepName: 'x'.repeat(65) })],
  ['pass', decision({ pass: 0 })], ['pass', decision({ pass: 101 })],
  ['questions', decision({ questions: '' })], ['questions', decision({ questions: 'q'.repeat(4001) })], ['questions', decision({ questions: null })],
  ['truncated', decision({ truncated: 'no' })], ['truncated', decision({ truncated: undefined })],
  ['answer', decision({ answer: '  ' })], ['answer', decision({ answer: 'a'.repeat(4001) })],
  ['createdAt', decision({ createdAt: 'today' })], ['createdAt', decision({ createdAt: undefined })],
])('rejects a decision with a bad %s', (field, record) => {
  expect(() => parseDecision(record)).toThrow(`Invalid decision`);
  expect(() => parseDecision(record)).toThrow(field);
});
it('never repeats what was asked or answered in a failure', () => {
  let failure;
  try { parseDecision(decision({ pass: 0, questions: 'the secret plan?', answer: 'use the secret' })); } catch (error) { failure = error; }
  expect(failure.message).not.toContain('secret');
  expect(failure.message).toContain('4');
});
it('accepts a page of decisions and an empty page', () => {
  expect(parseDecisionPage(decisionPage([decision(), decision({ id: 5 })], { hasNextPage: true, totalElements: 60, totalPages: 2 }))).toEqual({
    decisions: [decision(), decision({ id: 5 })], hasNextPage: true, total: 60,
  });
  expect(parseDecisionPage(decisionPage([]))).toEqual({ decisions: [], hasNextPage: false, total: 0 });
});
it.each([
  ['body', null],
  ['data', { page: decisionPage().page }],
  ['data', { data: 'none', page: decisionPage().page }],
  ['page', { data: [] }],
  ['page.hasNextPage', decisionPage([], { hasNextPage: 'no' })],
  ['page.totalElements', decisionPage([], { totalElements: -1 })],
  ['page.totalElements', decisionPage([], { totalElements: undefined })],
  ['page.currentPage', decisionPage([], { currentPage: -1 })],
  ['page.size', decisionPage([], { size: 0 })],
  ['page.totalPages', decisionPage([], { totalPages: 1.5 })],
  ['pass', decisionPage([decision({ pass: 0 })])],
])('rejects a decisions page with a bad %s', (field, body) => {
  expect(() => parseDecisionPage(body)).toThrow(field);
});

it('checks the fields the runs bar reads about loops and decisions', () => {
  expect(parseRunAutonomy(looping())).toBeUndefined();
  expect(parseRunAutonomy(validRun())).toBeUndefined();
});
it.each([
  ['run', () => null],
  ['agentsDecide', () => ({ ...validRun(), agentsDecide: undefined })],
  ['decisionCount', () => ({ ...validRun(), decisionCount: 2.5 })],
  ['steps', () => ({ ...validRun(), steps: 'none' })],
  ['steps[0]', () => ({ ...validRun(), steps: [null] })],
  ['steps[1].repeat', () => { const row = looping(); row.steps[1].repeat = null; return row; }],
  ['steps[1].repeat.max', () => looping({ mode: 'loop_back', toStepIndex: 0, max: 101 }, 0)],
  ['steps[1].roundsCompleted', () => looping({ mode: 'loop_back', toStepIndex: 0, max: 5 }, 5)],
  ['steps[1].roundsCompleted', () => looping({ mode: 'loop_back', toStepIndex: 0, max: 5 }, null)],
])('parseRunAutonomy rejects a malformed %s', (field, build) => {
  expect(() => parseRunAutonomy(build())).toThrow(field);
});

describe('parseAnswerPage', () => {
  const item = (extra = {}) => ({ id: 1, stepIndex: 0, stepName: 'Clarify', pass: 1, questions: '1. Which page?', answer: 'Login', createdAt: '2026-11-18T10:00:00.000Z', ...extra });
  const page = data => ({ data, page: { totalElements: data.length } });
  it('returns exactly the known fields, with null questions allowed', () => {
    expect(parseAnswers(page([{ ...item(), surprise: 1 }, item({ id: 2, questions: null })]))).toEqual({ answers: [item(), item({ id: 2, questions: null })], total: 2 });
  });
  it.each([
    [{ id: 0 }, 'id'], [{ stepIndex: 33 }, 'stepIndex'], [{ stepName: '' }, 'stepName'], [{ pass: 0 }, 'pass'],
    [{ questions: '' }, 'questions'], [{ answer: '' }, 'answer'], [{ answer: null }, 'answer'], [{ createdAt: 'then' }, 'createdAt'],
  ])('refuses an answer with %j', (extra, field) => {
    expect(() => parseAnswers(page([item(extra)]))).toThrow(`data[0].${field}`);
  });
  it('refuses a response without data or a page', () => {
    expect(() => parseAnswers({ page: { totalElements: 0 } })).toThrow('data');
    expect(() => parseAnswers({ data: [] })).toThrow('page');
    expect(() => parseAnswers(null)).toThrow('body');
  });

  it('checks a step\'s working time when the backend sends it, and accepts a backend that does not', () => {
    // The phone reads runs with this parser and also talks to a backend older than itself, which sends no elapsedMs.
    const without = validRun();
    delete without.steps[0].elapsedMs;
    expect(() => parseRun(without)).not.toThrow();
    const withTime = validRun();
    withTime.steps[0].elapsedMs = 252000;
    expect(parseRun(withTime).steps[0].elapsedMs).toBe(252000);
    for (const bad of [null, -1, 1.5, '5']) {
      const row = validRun();
      row.steps[0].elapsedMs = bad;
      expect(() => parseRun(row)).toThrow('elapsedMs');
    }
  });
});

it('accepts a run whose descriptive input holds paragraphs', () => {
  const run = validRun(); run.input = 'First paragraph.\n\nSecond paragraph.\n';
  expect(parseRun(run).input).toBe('First paragraph.\n\nSecond paragraph.\n');
});

it('accepts ordered public attachments and rejects digests', () => {
  const run = validRun();
  run.notesDir = '.codedeck/runs/abcdef12';
  run.attachments = [
    { name: 'a.txt', path: `${run.notesDir}/attachments/01-a.txt`, sizeBytes: 1 },
    { name: 'b.txt', path: `${run.notesDir}/attachments/02-b.txt`, sizeBytes: 2 },
  ];
  expect(parseRun(run).attachments).toEqual(run.attachments);
  expect(() => parseRun({ ...run, attachments: [{ ...run.attachments[0], digest: 'a'.repeat(64) }] })).toThrow('digest');
});

it.each([
  ['a carriage return', 'one\rtwo'],
  ['a tab', 'one\ttwo'],
  ['an escape', 'one\x1btwo'],
  ['a NUL', 'one\x00two'],
  ['more than 4096 characters', 'x'.repeat(4097)],
])('rejects run input with %s', (_label, input) => {
  const run = validRun(); run.input = input;
  expect(() => parseRun(run)).toThrow('input');
});

it('reads the team a run is labelled with, and accepts a backend that sends none', () => {
  const team = { name: 'Gemini team', changed: true };
  expect(parseRun({ ...validRun(), team }).team).toEqual(team);
  expect(parseRun({ ...validRun(), team: null }).team).toBeNull();
  const { team: _absent, ...older } = { ...validRun(), team: null };
  expect(() => parseRun(older)).not.toThrow();
  for (const bad of [{ name: '', changed: false }, { name: 'x'.repeat(65), changed: false }, { name: 'Team' }, { name: 'Team', changed: 'yes' }, 'Team', []]) {
    expect(() => parseRun({ ...validRun(), team: bad })).toThrow('team');
  }
});

it('accepts an owner-granted round inside the raised cap in both run parsers', () => {
  const granted = looping({ mode: 'loop_back', toStepIndex: 0, max: 5 }, 5);
  granted.steps[1] = { ...granted.steps[1], extraRounds: 1 };
  expect(parseRun(granted).steps[1]).toMatchObject({ extraRounds: 1, roundsCompleted: 5 });
  expect(() => parseRunAutonomy(granted)).not.toThrow();
  const pastGrant = looping({ mode: 'loop_back', toStepIndex: 0, max: 5 }, 6);
  pastGrant.steps[1] = { ...pastGrant.steps[1], extraRounds: 1 };
  expect(() => parseRun(pastGrant)).toThrow('steps[1].roundsCompleted');
  expect(() => parseRunAutonomy(pastGrant)).toThrow('steps[1].roundsCompleted');
});
it('reads runs stored before grants without the field, and rejects a malformed grant', () => {
  const legacy = looping();
  expect(parseRun(legacy).steps[1].extraRounds).toBeUndefined();
  const bad = looping();
  bad.steps[1] = { ...bad.steps[1], extraRounds: -1 };
  expect(() => parseRun(bad)).toThrow('steps[1].extraRounds');
  expect(() => parseRunAutonomy(bad)).toThrow('steps[1].extraRounds');
});
it('rejects extra rounds on a step that runs once in both run parsers', () => {
  for (const build of [() => { const row = looping(); row.steps[0] = { ...row.steps[0], extraRounds: 1 }; return row; }]) {
    expect(() => parseRun(build())).toThrow('steps[0].extraRounds');
    expect(() => parseRunAutonomy(build())).toThrow('steps[0].extraRounds');
  }
});

const pausedWith = pause => {
  const row = looping();
  row.steps[1] = { ...row.steps[1], status: 'limit_reached' };
  return { ...row, status: 'limit_paused', limitPause: pause };
};
const goodLoopPause = { stepIndex: 1, stepName: 'Test', repeatMode: 'loop_back', toStepIndex: 0, maxRounds: 5, extraRounds: 0, roundsCompleted: 5, attempt: 5 };
it('accepts the pause the grant binds to, including its loop-back target', () => {
  expect(parseRun(pausedWith(goodLoopPause)).limitPause).toEqual(goodLoopPause);
  const { toStepIndex: _dropped, ...passPause } = { ...goodLoopPause, repeatMode: 'until_complete' };
  expect(parseRun(pausedWith(passPause)).limitPause).toEqual(passPause);
});
it.each([
  ['limitPause.repeatMode', { ...goodLoopPause, repeatMode: 'once' }],
  ['limitPause.repeatMode', { ...goodLoopPause, repeatMode: 'forever' }],
  ['limitPause.toStepIndex', { ...goodLoopPause, toStepIndex: undefined }],
  ['limitPause.toStepIndex', { ...goodLoopPause, toStepIndex: 1 }],
  ['limitPause.toStepIndex', { ...goodLoopPause, toStepIndex: -1 }],
  ['limitPause.toStepIndex', (() => { const { toStepIndex: _dropped, ...pass } = { ...goodLoopPause, repeatMode: 'until_complete' }; return { ...pass, toStepIndex: 0 }; })()],
  ['limitPause.maxRounds', { ...goodLoopPause, maxRounds: 0 }],
  ['limitPause.extraRounds', { ...goodLoopPause, extraRounds: 101 }],
])('rejects a malformed %s', (field, pause) => {
  expect(() => parseRun(pausedWith(pause))).toThrow(field);
});

describe('phase budgets in a run', () => {
  const budget = { position: 2, number: 2, title: 'Phase 2', startRound: 1, granted: 0, allowance: 3, used: 2 };
  const phased = (fields = {}) => {
    const row = looping({ mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 });
    row.steps[1] = { ...row.steps[1], phaseBudgetState: 'applied', phaseBudget: budget, limit: null, ...fields };
    row.steps[0] = { ...row.steps[0], phaseBudgetState: 'off', phaseBudget: null, limit: null };
    return row;
  };

  it('reads a run with phase budgets in both run parsers, and one from a backend without them', () => {
    expect(parseRun(phased()).steps[1]).toMatchObject({ phaseBudgetState: 'applied', phaseBudget: budget, limit: null });
    expect(() => parseRunAutonomy(phased())).not.toThrow();
    expect(parseRun(looping()).steps[1].phaseBudget).toBeUndefined();
  });

  it.each([2, 100])('accepts an effective stall threshold of %s with no phase cap in final checks', noProgressRounds => {
    const row = phased({ phaseBudget: null });
    row.steps[1].repeat.noProgressRounds = noProgressRounds;
    for (const parse of [parseRun, parseRunAutonomy]) expect(() => parse(row)).not.toThrow();
  });

  it.each([null, undefined, 1, 2.5, 101, '3'])('rejects an invalid stall threshold of %s', noProgressRounds => {
    const row = phased();
    row.steps[1].repeat.noProgressRounds = noProgressRounds;
    for (const parse of [parseRun, parseRunAutonomy]) expect(() => parse(row)).toThrow('steps[1].repeat.noProgressRounds');
  });

  it('refuses stall limits on non-loop steps', () => {
    const row = phased();
    row.steps[0].repeat.noProgressRounds = 2;
    for (const parse of [parseRun, parseRunAutonomy]) expect(() => parse(row)).toThrow('steps[0].repeat.noProgressRounds');
  });

  it.each([
    ['steps[1].repeat.roundsPerPhase', { repeat: { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 11 } }],
    ['steps[1].repeat.roundsPerPhase', { repeat: { mode: 'loop_back', toStepIndex: 0, max: 2, roundsPerPhase: 3 }, roundsCompleted: 1 }],
    ['steps[1].phaseBudgetState', { phaseBudgetState: 'maybe' }],
    ['steps[1].phaseBudget', { phaseBudget: 'Phase 2' }],
    ['steps[1].phaseBudget.title', { phaseBudget: { ...budget, title: 7 } }],
    ['steps[1].phaseBudget.allowance', { phaseBudget: { ...budget, allowance: 0 } }],
    ['steps[1].phaseBudget.used', { phaseBudget: { ...budget, used: -1 } }],
    ['steps[1].limit', { limit: 'forever' }],
    ['steps[1].limit', { limit: 'phase', phaseBudget: null }],
    ['steps[1].phaseBudget', { repeat: { mode: 'loop_back', toStepIndex: 0, max: 40 }, phaseBudgetState: 'off' }],
    ['steps[1].phaseBudgetState', { repeat: { mode: 'loop_back', toStepIndex: 0, max: 40 }, phaseBudget: null, phaseBudgetState: 'applied' }],
    ['steps[1].phaseBudgetState', { phaseBudgetState: 'off' }],
    ['steps[1].phaseBudget.allowance', { phaseBudget: { ...budget, allowance: 4 } }],
  ])('rejects a malformed %s', (field, fields) => {
    expect(() => parseRun(phased(fields))).toThrow(field);
  });

  const pause = { stepIndex: 1, stepName: 'Test', repeatMode: 'loop_back', toStepIndex: 0, maxRounds: 40, extraRounds: 0, roundsCompleted: 2, attempt: 3,
    limit: 'phase', roundsPerPhase: 3, phaseGranted: 0, phaseTitle: 'Phase 2', phaseAllowance: 3 };
  const pausedPhased = limitPause => ({ ...phased({ status: 'limit_reached', limit: limitPause.limit === 'overall' ? 'overall' : 'phase' }), status: 'limit_paused', limitPause });

  it('accepts an upgrade only for a Final checks pause', () => {
    const row = pausedPhased({ ...pause, upgradeOnResume: true, phaseTitle: 'Final checks' });
    row.steps[1].phaseBudget = { ...budget, position: 0, number: 0, title: 'Final checks' };
    expect(parseRun(row).limitPause.upgradeOnResume).toBe(true);
    row.limitPause.upgradeOnResume = 'true';
    expect(() => parseRun(row)).toThrow('limitPause.upgradeOnResume');
    expect(() => parseRunAutonomy(row)).toThrow('limitPause.upgradeOnResume');
    expect(() => parseRun(pausedPhased({ ...pause, upgradeOnResume: true }))).toThrow('limitPause.upgradeOnResume');
  });
  it('checks the stop detail before displaying it on the runs bar', () => {
    expect(() => parseRunAutonomy(phased({ detail: 4 }))).toThrow('steps[1].detail');
  });

  it('reads a phase pause and an overall one', () => {
    expect(parseRun(pausedPhased(pause)).limitPause).toEqual(pause);
    const overall = { stepIndex: 1, stepName: 'Test', repeatMode: 'loop_back', toStepIndex: 0, maxRounds: 40, extraRounds: 0, roundsCompleted: 2, attempt: 3, limit: 'overall' };
    expect(parseRun(pausedPhased(overall)).limitPause).toEqual(overall);
  });

  it.each([
    ['limitPause.limit', { ...pause, limit: 'soon' }],
    ['limitPause.phaseGranted', { ...pause, phaseGranted: 101 }],
    ['limitPause.phaseTitle', { ...pause, phaseTitle: '' }],
    ['limitPause.phaseAllowance', { ...pause, phaseAllowance: 0 }],
    ['limitPause.phaseAllowance', { ...pause, phaseAllowance: 4 }],
    ['limitPause.roundsPerPhase', { ...pause, roundsPerPhase: 0 }],
  ])('rejects a malformed %s', (field, limitPause) => {
    expect(() => parseRun(pausedPhased(limitPause))).toThrow(field);
  });
});

it('requires a queued node assignment for next-round team changes in both run projections', () => {
  const run = validRun();
  const node = { ...run.steps[0], kind: 'node', nextAgentRound: true };
  const valid = { ...node, nextAgentId: 'c410a1b2-3456-4789-8abc-def012345678', nextAgentName: 'Replacement' };
  for (const parse of [parseRun, parseRunAutonomy]) {
    expect(() => parse({ ...run, steps: [valid] })).not.toThrow();
    for (const step of [node, { ...valid, kind: 'setup' }, ...[null, false, 'true', 1].map(nextAgentRound => ({ ...valid, nextAgentRound }))]) {
      expect(() => parse({ ...run, steps: [step] })).toThrow('nextAgentRound');
    }
  }
});
