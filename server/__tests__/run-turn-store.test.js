import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const AT = '2099-01-01T00:00:00.000Z';
const phase = (position, title = `Part ${position}`) => ({ position, number: position, title });
const agent = { id: AGENT_ID, name: 'builder', launchCommand: 'codex', resetCommand: '/clear' };
const node = (name, repeat) => ({ kind: 'node', role: '', askOwner: false, readOnly: false, approval: false, name, prompt: `${name} it`, repeat, agent });
const step = (overrides = {}) => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0,
  extraRounds: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0, phaseBudget: null, limit: null, ...overrides });
const definition = (overrides = {}) => ({ workflowId: WORKFLOW_ID, workflowName: 'Feature', workflowRevision: 1, agentsDecide: false,
  progressFile: null, notesDir: null, checks: { everyPhases: 3, verifyRepairs: true },
  steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 9 })], ...overrides });
const validRun = (overrides = {}) => ({ requestId: 'req-1', workflowId: WORKFLOW_ID, project: 'Demo', input: 'ship it', status: 'pending',
  stopReason: null, currentStepIndex: 0, error: null, definition: definition(), steps: [step(), step()], homePath: '/srv/home',
  worktreePath: '/srv/home/run', worktreeBranch: 'codedeck/run-abcd', baseCommit: null, worktreeState: 'not_created', worktreeDetail: null,
  inputRequest: null, taskId: null, finishedAt: null, ...overrides });
const opening = (overrides = {}) => ({ stepIndex: 0, kind: 'build', reason: 'start', phase: phase(1), agentId: AGENT_ID, agentName: 'builder',
  agentRevision: 4, agentEffort: 'high', rotationSize: 1, finishedBefore: [], ...overrides });
const check = (overrides = {}) => ({ stepIndex: 1, attempt: 1, kind: 'planned', result: 'repairs', covered: [{ ...phase(1), turn: 1 }],
  reopened: [{ ...phase(1), turn: 1, tasks: 2 }], ...overrides });

let db; let store; let id;
beforeEach(() => { db = new Database(':memory:'); store = createRunStore(db); id = store.create(validRun()).id; });
afterEach(() => db.close());

describe('the turns of a run', () => {
  it('opens, ends and lists them in order, numbered by the store', () => {
    store.turns.open(id, opening({ finishedBefore: [phase(9)] }));
    expect(store.turns.list(id)).toEqual([{ id: 1, runId: id, turn: 1, ...opening({ finishedBefore: [phase(9)] }), builtPhases: [],
      startedAt: expect.any(String), endedAt: null, endReason: null }]);
    store.turns.end(id, { builtPhases: [phase(1)], endReason: 'finished' });
    store.turns.open(id, opening({ reason: 'next_phase', phase: phase(2), agentEffort: null }));
    expect(store.turns.list(id).map(item => [item.turn, item.endReason, item.builtPhases.length])).toEqual([[1, 'finished', 1], [2, null, 0]]);
  });

  it('keeps a phase title as the todo has it, with a tab in it', () => {
    const tabbed = phase(1, 'Store\tand routes');
    store.turns.open(id, opening({ phase: tabbed, finishedBefore: [tabbed] }));
    store.turns.end(id, { builtPhases: [tabbed], endReason: 'finished' });
    expect(store.turns.list(id)[0]).toMatchObject({ phase: tabbed, finishedBefore: [tabbed], builtPhases: [tabbed] });
  });

  it('keeps that it is not known what was finished before', () => {
    store.turns.open(id, opening({ phase: null, finishedBefore: null }));
    expect(store.turns.list(id)[0].finishedBefore).toBeNull();
  });

  it('lets a run have one open turn only', () => {
    store.turns.open(id, opening());
    expect(() => store.turns.open(id, opening())).toThrow(/open turn/);
    expect(() => db.prepare(`INSERT INTO pipeline_run_turns (run_id, turn, step_index, kind, reason, agent_id, agent_name, agent_revision, rotation_size, started_at)
      VALUES (?, 2, 0, 'build', 'start', ?, 'builder', 1, 1, '2027-01-01T00:00:00.000Z')`).run(id, AGENT_ID)).toThrow(/UNIQUE/);
  });

  it('refuses to end a turn that is not there', () => {
    expect(() => store.turns.end(id, { builtPhases: [], endReason: 'check' })).toThrow(/no open turn/);
  });

  it('goes with its run', () => {
    store.turns.open(id, opening());
    store.turns.appendCheck(id, check());
    db.prepare('DELETE FROM pipeline_runs WHERE id = ?').run(id);
    expect(db.prepare('SELECT count(*) AS n FROM pipeline_run_turns').get().n + db.prepare('SELECT count(*) AS n FROM pipeline_run_checks').get().n).toBe(0);
  });

  it.each([
    ['stepIndex', -1], ['stepIndex', 33], ['kind', 'test'], ['reason', 'luck'], ['phase', {}], ['phase', { ...phase(1), position: 0 }],
    ['phase', { ...phase(1), number: -1 }], ['phase', { ...phase(1), title: 'x'.repeat(121) }], ['phase', { ...phase(1), title: 'a\nb' }],
    ['phase', undefined], ['agentId', 'builder'], ['agentName', ' '], ['agentName', 'x'.repeat(65)], ['agentRevision', 0], ['agentRevision', undefined],
    ['agentEffort', ''], ['agentEffort', undefined], ['rotationSize', 0], ['rotationSize', 9], ['finishedBefore', undefined], ['finishedBefore', [{}]],
    ['mood', 'good'],
  ])('refuses a turn with %s %j', (field, value) => {
    expect(() => store.turns.open(id, opening({ [field]: value }))).toThrow(field);
    expect(store.turns.list(id)).toEqual([]);
  });

  it('gives a repair turn no phase', () => {
    expect(() => store.turns.open(id, opening({ kind: 'repair', reason: 'repair' }))).toThrow('phase');
    expect(store.turns.open(id, opening({ kind: 'repair', reason: 'repair', phase: null })).phase).toBeNull();
  });

  it.each([['builtPhases', null], ['builtPhases', [{ position: 1 }]], ['endReason', 'bored'], ['endReason', null]])('refuses an end with %s %j', (field, value) => {
    store.turns.open(id, opening());
    expect(() => store.turns.end(id, { builtPhases: [], endReason: 'check', [field]: value })).toThrow(field);
    expect(store.turns.list(id)[0].endedAt).toBeNull();
  });

  it.each([
    ['turn', 0], ['step_index', -1], ['kind', 'test'], ['reason', 'luck'], ['phase_position', null], ['phase_number', -1], ['phase_title', null],
    ['agent_id', 'x'], ['agent_name', ''], ['agent_revision', 0], ['agent_effort', ''], ['rotation_size', 9], ['finished_before', 'no'],
    ['finished_before', '{}'], ['built_phases', '[1]'], ['started_at', 'today'], ['ended_at', 'today'], ['end_reason', 'bored'], ['end_reason', null],
  ])('names a stored %s of %j', (column, value) => {
    store.turns.open(id, opening());
    store.turns.end(id, { builtPhases: [], endReason: 'check' });
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`UPDATE pipeline_run_turns SET ${column} = ?`).run(value);
    expect(() => store.turns.list(id)).toThrow(new RegExp(`pipeline_run_turns row 1 field ${column}`));
  });
});

describe('the checks of a run', () => {
  it('keeps one for each attempt of the check step', () => {
    store.turns.appendCheck(id, check());
    store.turns.appendCheck(id, check({ attempt: 2, result: 'passed', reopened: [] }));
    expect(store.turns.listChecks(id)).toMatchObject([check(), { attempt: 2, result: 'passed', reopened: [] }]);
    expect(() => store.turns.appendCheck(id, check())).toThrow(/UNIQUE/);
  });

  it('keeps a phase that was finished before the run without a turn', () => {
    const before = check({ kind: 'final', covered: [{ ...phase(1), turn: null }], reopened: [{ ...phase(1), turn: null, tasks: 1 }] });
    store.turns.appendCheck(id, before);
    expect(store.turns.listChecks(id)).toMatchObject([before]);
  });

  it.each([
    ['stepIndex', -1], ['attempt', 0], ['kind', 'big'], ['result', 'maybe'], ['covered', null], ['covered', [phase(1)]], ['covered', [{ ...phase(1), turn: 0 }]],
    ['reopened', [{ ...phase(1), turn: 1, tasks: 0 }]], ['reopened', [{ ...phase(1), turn: 1 }]], ['mood', 'good'],
  ])('refuses a check with %s %j', (field, value) => {
    expect(() => store.turns.appendCheck(id, check({ [field]: value }))).toThrow(field);
  });

  it.each([['step_index', -1], ['attempt', 0], ['kind', 'big'], ['result', 'maybe'], ['covered', 'no'], ['reopened', '[{}]'], ['created_at', 'today']])('names a stored %s of %j', (column, value) => {
    store.turns.appendCheck(id, check());
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`UPDATE pipeline_run_checks SET ${column} = ?`).run(value);
    expect(() => store.turns.listChecks(id)).toThrow(new RegExp(`pipeline_run_checks row 1 field ${column}`));
  });
});

describe('a turn and the run transition it belongs to', () => {
  const running = { status: 'running', steps: [step({ status: 'running', attempt: 1 }), step()] };

  it('leaves one audit event for each turn, with numbers and fixed words only', () => {
    store.update(id, {}, { turns: { open: opening() } });
    store.update(id, {}, { turns: { end: { builtPhases: [phase(1)], endReason: 'check' }, open: opening({ kind: 'repair', reason: 'repair', phase: null }) } });
    expect(store.auditPage(id, { page: 0, size: 100, direction: 'asc', stepIndex: null }).data.filter(event => event.kind === 'turn_started').map(event => event.detail))
      .toEqual(['Turn 1: build, start, phase 1', 'Turn 2: repair, repair']);
  });

  it('are written together', () => {
    store.update(id, running, { turns: { open: opening() } });
    store.update(id, { steps: [step({ status: 'running', attempt: 1, iteration: 1 }), step()] },
      { turns: { end: { builtPhases: [phase(1)], endReason: 'finished' }, open: opening({ reason: 'next_phase', phase: phase(2) }) } });
    expect(store.turns.list(id).map(item => item.endReason)).toEqual(['finished', null]);
  });

  it('are both left undone when the turn is refused', () => {
    expect(() => store.update(id, running, { turns: { open: opening({ agentRevision: 0 }) } })).toThrow('agentRevision');
    expect(store.get(id).status).toBe('pending');
  });

  it('are both left undone when the run is refused', () => {
    store.turns.open(id, opening());
    expect(() => store.update(id, { status: 'nonsense' }, { turns: { end: { builtPhases: [], endReason: 'check' } } })).toThrow('status');
    expect(store.turns.list(id)[0].endReason).toBeNull();
  });

  it('leaves the turn alone when the run has moved on', () => {
    expect(store.update(id, running, { expectedUpdatedAt: '2020-01-01T00:00:00.000Z', turns: { open: opening() } })).toBeNull();
    expect(store.turns.list(id)).toEqual([]);
  });

  it.each([['complete', { status: 'complete', finishedAt: AT }], ['released', { worktreeState: 'released' }], ['removed', { worktreeState: 'removed' }]])('ends the open turn of a run that is %s', (_, patch) => {
    store.turns.open(id, opening());
    store.update(id, patch);
    expect(store.turns.list(id)[0]).toMatchObject({ endReason: 'run_ended', builtPhases: [] });
  });

  it.each([['stopped', { status: 'stopped', stopReason: 'user', finishedAt: AT }], ['failed', { status: 'error', error: 'broke', finishedAt: AT }]])('keeps the open turn of a %s run for Resume', (_, patch) => {
    store.turns.open(id, opening());
    store.update(id, patch);
    expect(store.turns.list(id)[0].endedAt).toBeNull();
  });
});

describe('the check settings of a run', () => {
  it('are pinned as given, and absent from a run without them', () => {
    expect(store.get(id).definition.checks).toEqual({ everyPhases: 3, verifyRepairs: true });
    const { checks, ...old } = definition();
    expect(store.get(store.create(validRun({ requestId: 'old', definition: old })).id).definition).not.toHaveProperty('checks');
  });

  it.each([[{ everyPhases: 0, verifyRepairs: true }, 'everyPhases'], [{ everyPhases: 3 }, 'verifyRepairs'], [{ everyPhases: 3, verifyRepairs: 1 }, 'verifyRepairs'],
    [null, 'checks'], [{ everyPhases: 3, verifyRepairs: true, other: 1 }, 'other']])('refuse %j on write and on read', (checks, field) => {
    expect(() => store.create(validRun({ requestId: 'bad', definition: definition({ checks }) }))).toThrow(new RegExp(`definition\\.checks.*${field === 'checks' ? '' : field}`));
    db.prepare("UPDATE pipeline_runs SET definition = json_set(definition, '$.checks', json(?))").run(JSON.stringify(checks));
    expect(() => store.get(id)).toThrow(/definition\.checks/);
  });

  it('refuse a run whose steps have no check', () => {
    expect(() => store.create(validRun({ requestId: 'bad', steps: [step()], definition: definition({ steps: [node('Develop', { mode: 'once' })] }) }))).toThrow(/definition\.checks/);
  });
});

describe('the passed checks of a step', () => {
  const withRounds = (checksPassed, index = 1) => [0, 1].map(at => step(at === index ? { checksPassed, ...(at === 1 && { roundsCompleted: 2 }) } : {}));
  it.each([0, 1, 2])('keeps %i of two rounds', (count) => {
    expect(store.update(id, { steps: withRounds(count) }).steps[1].checksPassed).toBe(count);
  });
  it('is absent from a run that never had it', () => expect(store.get(id).steps[1]).not.toHaveProperty('checksPassed'));
  it.each([-1, 3, 1.5, '1', null])('refuses %j of two rounds', (count) => {
    expect(() => store.update(id, { steps: withRounds(count) })).toThrow('steps[1].checksPassed');
  });
  it('refuses it on a step that does not loop back', () => {
    expect(() => store.update(id, { steps: withRounds(0, 0) })).toThrow('steps[0].checksPassed');
  });
});

describe('the check a step is at', () => {
  const held = (change = {}) => ({ kind: 'planned', covered: [{ ...phase(1), turn: 1 }], finished: [{ ...phase(1), turn: 1 }, { ...phase(2), turn: null }], ...change });
  const withCheck = (check, index = 1) => [0, 1].map(at => step(at === index ? { check } : {}));
  it('is kept as it started', () => expect(store.update(id, { steps: withCheck(held()) }).steps[1].check).toEqual(held()));
  it('is absent from a run that never had it', () => expect(store.get(id).steps[1]).not.toHaveProperty('check'));
  it.each([
    [null, 'check'], ['planned', 'check'], [held({ kind: 'weekly' }), 'check.kind'], [held({ covered: null }), 'check.covered'], [held({ covered: [phase(1)] }), 'check.covered'],
    [held({ finished: [{ ...phase(1), turn: 0 }] }), 'check.finished'], [held({ finished: undefined }), 'check.finished'], [held({ mood: 'good' }), 'check.mood'],
  ])('refuses %j on write and on read', (check, field) => {
    expect(() => store.update(id, { steps: withCheck(check) })).toThrow(`steps[1].${field}`);
    db.prepare("UPDATE pipeline_runs SET steps = json_set(steps, '$[1].check', json(?)) WHERE id = ?").run(JSON.stringify(check), id);
    expect(() => store.get(id)).toThrow(`steps[1].${field}`);
  });
  it('refuses it on a step that does not loop back', () => {
    expect(() => store.update(id, { steps: withCheck(held(), 0) })).toThrow('steps[0].check');
  });
});
