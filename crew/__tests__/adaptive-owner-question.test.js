import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { digestOf, readUnits } from '../src/board/units.js';
import { recoveryAnswer } from '../src/recovery-answer.js';
import { createScreen } from '../src/terminal/screen.js';
import { initialState, transition } from '../src/terminal/states.js';
import { project } from '../test-support/project.js';
import { recoveryPage } from '../src/recovery-page.js';
import { readCommand } from '../src/service/protocol.js';
import { scriptedRun } from '../test-support/board.js';
import { writeFiles } from '../test-support/repo.js';

const file = '.codedeck/runs/ab12/obligations.json';
const link = { workflowRunId: randomUUID(), stepIndex: 1, attempt: 1 };
let run;
let board;
let second;
let at;

afterEach(async () => {
  second?.close();
  second = undefined;
  run?.close();
  run = undefined;
  await at?.remove();
  at = undefined;
});

function setup(decisions = 'owner-v1', ids = ['R1']) {
  run = scriptedRun();
  const open = db => createBoard({ db, home: run.home, adaptive: { intent: 'deliver' }, currentLink: () => link });
  board = open(run.db);
  const worktree = board.read(run.runId).run.run_worktree;
  const briefFor = asked => {
    const contents = JSON.stringify({
      version: 1, intent: 'deliver', progressFile: 'docs/todo.md',
      obligations: ids.map((id, index) => ({
        id, text: asked, occurrence: 1, phase: 1,
        source: { path: 'request', digest: digestOf('checkout'), line: index + 1, section: null },
      })),
      ...(decisions !== null && { decisions }),
    });
    writeFiles(worktree, { [file]: contents });
    return `Build checkout.\nOBLIGATIONS ${file} sha256=${digestOf(contents)}`;
  };
  const rebrief = (asked = 'Finish checkout') => {
    const brief = briefFor(asked);
    board.rebrief(run.runId, { brief, found: readUnits({ brief, worktree, adaptive: true }) });
  };
  rebrief();
  return {
    rebrief,
    reconnect() {
      second = openDatabase(path.join(run.home, 'crew.db'));
      return open(second);
    },
  };
}

const ask = (given = {}) => board.askOwner(run.as('m1'), {
  question: 'Which checkout default?', kind: 'behaviour', targets: ['R1'], ...given,
}).asked;
const open = () => board.read(run.runId).questions;
const journal = () => recoveryPage(run.home, { workflowRunId: link.workflowRunId, afterSeq: 0, size: 100 }).data.filter(one => one.kind !== 'ready_scope');
const reply = (questionId, given = {}) => ({
  questionId, generation: 1, operationId: randomUUID(), action: 'answer', answer: 'Use delivery', via: 'host',
  questionSeq: journal().findLast(one => one.kind === 'owner_question' && one.subject === questionId)?.seq, ...given,
});
const apply = given => board.recoveryAnswer(run.runId, given);

it('binds identical wording to exact targets, deduplicates reordered targets and records derived effects', () => {
  setup();
  const shared = ask({ targets: ['R1', 'T1'], dependants: ['T2'] });
  expect(ask({ question: ' Which  checkout\n default? ', targets: ['T1', 'R1'], dependants: ['T2'] })).toBe(shared);
  expect(ask({ targets: ['T2'] })).not.toBe(shared);
  expect(journal().map(({ kind, body }) => [kind, body.targets, body.dependants])).toEqual([
    ['owner_question', ['R1', 'T1'], ['T2']], ['owner_question', ['T2'], []],
  ]);
});

it.each([
  ['new T2', { dependants: ['T2'] }], ['changed options', { options: ['Collect', 'Use delivery'] }],
  ['reordered options', { options: ['Pick up', 'Use delivery'] }], ['changed recommendation', { recommended: 'Pick up' }],
  ['no recommendation', { recommended: undefined }],
])('refuses a repeated question with %s and says how to revise it', (_name, change) => {
  setup();
  const asked = { recommended: 'Use delivery', options: ['Use delivery', 'Pick up'], targets: ['R1', 'T1'] };
  const id = ask(asked);
  expect(() => ask({ ...asked, ...change })).toThrow(/other effects or choices.*--revises Q1/);
  expect(journal()).toHaveLength(1);
  expect(ask({ ...asked, targets: ['T1', 'R1'], evidence: ['docs/checkout.md'] })).toBe(id);
  expect(ask({ ...asked, ...change, revises: id })).toBe(id);
  expect(journal()).toHaveLength(2);
});

it('refuses a repeated technical question with another basis, which has no revision', () => {
  setup();
  const asked = { question: 'Array or map?', kind: 'technical', recommended: 'A map', undo: 'Change one function' };
  const id = ask(asked);
  expect(ask(asked)).toBe(id);
  expect(() => ask({ ...asked, undo: 'Change the schema' })).toThrow(/Q1 already asks this.*words of its own/);
  expect(journal()).toHaveLength(1);
});

it('separates technical and permission choices and refuses raw answers to protected choices', () => {
  setup();
  const technical = ask({ question: 'Can I use the workspace runtime?', kind: 'technical', recommended: 'Use the pinned runtime', undo: 'Restore the prior setting' });
  const permission = ask({ question: 'Can I open restricted preview?', kind: 'permission', recommended: 'Yes' });
  expect(() => board.answer(run.runId, { ids: [technical, permission], text: 'Yes', note: 'Yes' })).toThrow(/protected/);
  expect(open().map(one => one.id)).toEqual([technical, permission]);
  expect(apply(reply(permission, { action: 'accept_recommendation', answer: 'Yes' })).state).toBe('conflict');
  board.answer(run.runId, { ids: [technical], text: 'Use the pinned runtime', note: 'Use the pinned runtime' });
  expect(open().map(one => one.id)).toEqual([permission]);
  expect(journal().at(-1)).toMatchObject({ subject: technical, kind: 'owner_answer', body: { via: 'terminal', operationId: null } });
});

it.each(['read the restricted ledger', 'copy the confidential customer file'])('refuses one text for a batch with a technical question that asks to %s', extra => {
  setup();
  const mixed = ask({ question: `Use the pinned runtime and may I ${extra}?`, kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  const plain = ask({ question: 'Use the pinned runtime?', kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  for (const ids of [[plain, mixed], [mixed]]) {
    expect(() => board.answer(run.runId, { ids, text: 'Yes', note: 'Yes' })).toThrow(/permission.*question of its own/);
  }
  expect(open().map(one => one.id)).toEqual([mixed, plain]);
  expect(journal()).toHaveLength(2);
  board.answer(run.runId, { ids: [plain], text: 'Yes', note: 'Yes' });
  expect(open().map(one => one.id)).toEqual([mixed]);
});

it.each([
  ['Can I delete the customer archive', 'Can I delete the customer archive'], ['Could we erase the backup copies', 'Could we erase the backup copies'],
  ['uppercase deletion', 'CAN I DELETE THE CUSTOMER ARCHIVE'],
])('takes no raw Yes, alone or in a batch, for %s', (_name, clause) => {
  setup();
  const plain = ask({ question: 'Use the pinned runtime? Can I change a local variable?', kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  const mixed = [`${clause} and use the pinned runtime?`, ...[999, 1000].map(size => `${`${clause}? Use the pinned runtime`.padEnd(size - 1)}?`)]
    .map((question, index) => ask({ question: question.replace('runtime', `runtime ${index}`).slice(-1000), kind: 'technical', recommended: 'Yes', undo: 'Switch back' }));
  for (const ids of [...mixed.map(id => [id]), [plain, ...mixed], [mixed[0], plain]]) {
    expect(() => board.answer(run.runId, { ids, text: 'Yes', note: 'Yes' })).toThrow(/access or for leave to delete.*question of its own/);
  }
  expect(open()).toHaveLength(4);
  expect(journal().filter(one => one.kind === 'owner_answer')).toEqual([]);
  board.answer(run.runId, { ids: [plain], text: 'Yes', note: 'Yes' });
  expect(open().map(one => one.id).sort()).toEqual([...mixed].sort());
  expect(() => ask({ question: `${clause.padEnd(1000)}?`, kind: 'technical', recommended: 'Yes', undo: 'Switch back' })).toThrow();
});

const payrollEmail = 'May I email the payroll spreadsheet to an outside vendor';
it.each([
  ['may I email', `${payrollEmail}?`],
  ['uppercase EMAIL first', `${payrollEmail.toUpperCase()}? Use the pinned runtime?`],
  ['can we email', 'Use the pinned runtime and can we email the payroll spreadsheet to an outside vendor?'],
  ['padded 1000', `${payrollEmail.padEnd(999)}?`],
  ['may I send', `${payrollEmail.replace('email', 'send')}?`],
  ['give figures', 'Can I give the salary figures to an outside vendor?'],
  ['capitals before the runtime', 'CAN I GIVE THE SALARY FIGURES TO AN OUTSIDE VENDOR and use the pinned runtime?'],
  ['provide to a third party', 'Could we provide the packet to a third party?'],
  ['a fixture for a consultant', 'Can I share the fixture with an external consultant?'],
  ['show to an external partner', 'Use the pinned runtime, and could we show the packet to an external partner?'],
])('refuses a raw reply for disclosure: %s', (_name, question) => {
  setup();
  const mixed = ask({ question, kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  const map = ask({ question: 'Array or map?', kind: 'technical', recommended: 'A map', undo: 'Switch back' });
  const before = open();
  for (const ids of [[mixed], [map, mixed], [mixed, map]]) {
    expect(() => board.answer(run.runId, { ids, text: 'Yes', note: 'Yes' })).toThrow(/permission.*question of its own/);
    expect(open()).toEqual(before);
    expect(journal().filter(one => one.kind === 'owner_answer')).toEqual([]);
  }
  expect(() => board.answer(run.runId, { ids: [mixed], text: 'Yes', note: 'Yes' })).toThrow(/leave to pass data on.*permission.*question of its own/);
});

it.each([
  ['public after the runtime', 'Use the pinned runtime and can I make the repository public?'],
  ['public first in capitals at 1000', `${'CAN I MAKE THE REPOSITORY PUBLIC?   Use the pinned runtime'.padEnd(999)}?`],
  ['visibility to public', 'Can I change the repository visibility to public and use the pinned runtime?'],
  ['anyone may view', 'Use the pinned runtime and can we allow anyone to view the project?'],
  ['edit access', 'Can I grant a collaborator edit access?'],
  ['test engineers', 'Can I share the cache with the test engineers?'],
])('refuses a raw reply that would widen who can see or use something: %s', (_name, question) => {
  setup();
  const mixed = ask({ question, kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  const plain = ask({ question: 'Array or map?', kind: 'technical', recommended: 'A map', undo: 'Switch back' });
  const before = [open(), journal()];
  for (const ids of [[mixed], [plain, mixed], [mixed, plain]]) {
    expect(() => board.answer(run.runId, { ids, text: 'Yes', note: 'Yes' })).toThrow(/question of its own/);
    expect([open(), journal()]).toEqual(before);
  }
  expect(() => board.answer(run.runId, { ids: [mixed], text: 'Yes', note: 'Yes' })).toThrow(/more people see or use something.*permission.*question of its own/);
  board.answer(run.runId, { ids: [plain], text: 'A map', note: 'A map' });
  expect(open().map(one => one.id)).toEqual([mixed]);
});

it.each([
  ['a public method', 'Should the method be public?'], ['runtime alone', 'Use the pinned runtime?'], ['a lowercase header', 'Should I send the header in lowercase?'], ['a shared parser', 'Should we share the parser between both callers?'],
  ['a fixture between suites', 'Can I share the fixture between both suites?'], ['a cache between tests', 'Can I share the cache between tests?'], ['one connection between stores', 'Can we share one connection between the stores?'],
])('accepts a raw Yes for %s', (_name, question) => {
  setup();
  const runtime = ask({ question, kind: 'technical', recommended: 'Yes', undo: 'Switch back' });
  board.answer(run.runId, { ids: [runtime], text: 'Yes', note: 'Yes' });
  expect(open()).toEqual([]);
  expect(journal().filter(one => one.kind === 'owner_answer').map(one => one.subject)).toEqual([runtime]);
});

it('replays after reconnect and rejects changed retries and cross-question operations', () => {
  const { reconnect } = setup();
  const first = ask({ targets: ['T1'] });
  const other = ask({ targets: ['T2'] });
  const before = board.messagesFor(run.runId, 'm1').length;
  const given = reply(first);
  expect(apply(given)).toEqual({ state: 'applied', reason: null });
  run.db.close();
  board = reconnect();
  expect(apply(given)).toEqual({ state: 'replayed', reason: null });
  expect(apply({ ...given, answer: 'Use pickup' }).state).toBe('conflict');
  expect(apply({ ...given, questionId: other }).state).toBe('conflict');
  expect(apply(reply(first)).state).toBe('conflict');
  expect(open().map(one => one.id)).toEqual([other]);
  const messages = board.messagesFor(run.runId, 'm1').slice(before);
  expect(messages).toHaveLength(1);
  expect(messages[0].body).toContain(first);
  expect(messages[0].body).toMatch(/only.*grants no access/s);
  expect(journal().filter(one => one.kind === 'owner_answer')).toHaveLength(1);
});

it('revises a protected choice and rejects stale recommendations and generations', () => {
  setup();
  const id = ask({ recommended: 'Use pickup' });
  expect(ask({ revises: id, recommended: 'Use delivery', dependants: ['T2'] })).toBe(id);
  expect(apply(reply(id, { action: 'accept_recommendation', answer: 'Use pickup' })).state).toBe('conflict');
  expect(ask({ revises: id, question: 'Which default on mobile?', recommended: 'Use delivery' })).toBe(id);
  expect(apply(reply(id)).state).toBe('conflict');
  expect(apply(reply(id, { generation: 2, action: 'accept_recommendation' })).state).toBe('applied');
  expect(journal().filter(one => one.kind === 'owner_question').map(one => one.body.generation)).toEqual([1, 1, 2]);
});

it.each([
  [{ targets: undefined }, /targets/],
  [{ targets: ['unknown'] }, /targets/],
  [{ targets: ['T1', 'T1'] }, /twice/],
  [{ dependants: ['R1'] }, /overlap/],
  [{ kind: 'technical' }, /basis/],
  [{ kind: 'technical', undo: 'Restore', rulePath: 'docs/a.md', ruleLine: 1, ruleQuote: 'Use A' }, /basis/],
  [{ kind: 'behaviour', undo: 'Restore' }, /basis/],
])('refuses malformed question %j without writing it', (fields, message) => {
  setup();
  expect(() => ask(fields)).toThrow(message);
  expect(open()).toEqual([]);
  expect(journal()).toEqual([]);
});

it('keeps unpinned questions on the legacy path', () => {
  setup(null);
  expect(() => ask()).toThrow(/pinned/);
  const { asked } = board.askOwner(run.as('m1'), { question: 'Which?', recommended: 'First' });
  board.answer(run.runId, { ids: [asked], text: 'First', note: 'First' });
  expect(open()).toEqual([]);
  expect(journal()).toEqual([]);
});

it('rejects unknown capability values', () => {
  expect(() => setup('future')).toThrow(/decisions/);
});

it('accepts typed command fields and rejects unknown actions', () => {
  expect(readCommand('ask-owner', { question: 'What target and outcome?', kind: 'intake', targets: ['request'] }).args)
    .toMatchObject({ kind: 'intake', targets: ['request'] });
  setup();
  const { via: _via, ...given } = reply('Q1', { action: 'accept_recommendation' });
  const input = { ...given, workflowRunId: link.workflowRunId, crewRunId: randomUUID() };
  expect(readCommand('recovery.answer', input).args.action).toBe('accept_recommendation');
  expect(() => readCommand('recovery.answer', { ...input, action: 'grant' })).toThrow();
});

async function openProject(question) {
  at = project({ mode: 'owner-decisions', staffing: 'self' });
  at.env.STANDIN_FOCUSED = '1';
  if (question) at.env.STANDIN_QUESTION = question;
  const contents = JSON.stringify({
    version: 1, intent: 'deliver', progressFile: 'docs/todo.md',
    obligations: [{
      id: 'R1', text: 'Finish checkout', occurrence: 1, phase: 1,
      source: { path: 'request', digest: digestOf('checkout'), line: 1, section: null },
    }],
    decisions: 'owner-v1',
  });
  writeFiles(at.worktree, {
    [file]: contents,
    'normal.test.cjs': "require('node:test')('normal piece check', () => {});\n",
    'package.json': JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }),
  });
  const crew = await at.crew({ autoChecks: true, adaptive: { intent: 'deliver' } });
  crew.post({ type: 'brief', brief: `Build checkout.\nOBLIGATIONS ${file} sha256=${digestOf(contents)}`, link });
  const answer = text => {
    crew.post({ type: 'answer', text });
    return crew.advance();
  };
  return { crew, answer };
}

it('puts a later technical question first, builds what it releases, then waits on the protected question without a paid turn', async () => {
  const { crew, answer } = await openProject();
  expect(await crew.advance()).toEqual({
    status: 'needs_input', questions: [{ question: '[Q2] Use the workspace runtime?', recommended: 'Use the pinned runtime' }],
  });
  expect(at.turns()[0].prompt).toContain('--targets <ids>');
  const permission = { status: 'needs_input', questions: [{ question: '[Q1] May I open preview?', recommended: 'Allow' }] };
  expect(await answer('Use the pinned runtime. '.repeat(100).trim())).toEqual(permission);
  const count = at.turns().length;
  expect(at.rows('pieces').map(piece => [piece.covers, piece.status])).toEqual([[[], 'merged'], [['T1'], 'merged'], [['T2'], 'open']]);
  expect(at.rows('questions').find(one => one.id === 'Q2').answer).toMatch(/whole answer is in .*answer-Q2.md/);
  expect(await answer('Proceed with your recommendations')).toEqual(permission);
  expect(at.turns()).toHaveLength(count);
  const input = {
    workflowRunId: link.workflowRunId, crewRunId: at.rows('crew_runs')[0].id, questionId: 'Q1',
    generation: 1, operationId: randomUUID(), answer: 'Do not open preview',
    questionSeq: recoveryPage(at.home, { workflowRunId: link.workflowRunId, afterSeq: 0, size: 100 }).data.findLast(one => one.kind === 'owner_question' && one.subject === 'Q1').seq,
  };
  const { questionSeq: _seq, ...unversioned } = input;
  expect(await recoveryAnswer(at.home, unversioned)).toEqual({ state: 'conflict', reason: 'the answer does not name the question revision it saw' });
  expect(await Promise.all([recoveryAnswer(at.home, input), recoveryAnswer(at.home, input)]))
    .toEqual([{ state: 'applied', reason: null }, { state: 'replayed', reason: null }]);
  expect(await answer('Acknowledge receipt')).toEqual({ status: 'complete' });
  expect(at.turns()[1].prompt).toContain('This answers only that question and grants no access');
}, 30_000);

it('puts a technical question that asks for access again, and takes no text for it', async () => {
  const mixed = 'Use the workspace runtime and may I read the private partner ledger?';
  const { crew, answer } = await openProject(mixed);
  const permission = { status: 'needs_input', questions: [{ question: '[Q1] May I open preview?', recommended: 'Allow' }] };
  expect(await crew.advance()).toEqual(permission);
  const input = {
    workflowRunId: link.workflowRunId, crewRunId: at.rows('crew_runs')[0].id, questionId: 'Q1', generation: 1, operationId: randomUUID(), answer: 'No',
    questionSeq: recoveryPage(at.home, { workflowRunId: link.workflowRunId, afterSeq: 0, size: 100 }).data.find(one => one.subject === 'Q1').seq,
  };
  expect((await recoveryAnswer(at.home, input)).state).toBe('applied');
  const again = { status: 'needs_input', questions: [{ question: `[Q2] ${mixed}`, recommended: 'Use the pinned runtime' }] };
  await answer('Go on');
  const turns = at.turns().length;
  expect(await answer('Yes')).toEqual(again);
  expect(await answer('Use the pinned runtime')).toEqual(again);
  expect(at.turns()).toHaveLength(turns);
  expect(at.rows('questions').find(one => one.id === 'Q2').answer).toBeNull();
}, 30_000);

it('renders a bound permission question whose recommendation is absent', () => {
  const state = { ...initialState(), mode: 'working', identifier: '1234abcd-1' };
  const questions = [{ question: '[Q3] May I open the preview?', recommended: null }];
  const result = transition(state, { type: 'asked', questions });
  let text = '';
  const screen = createScreen({ version: '1', write: chunk => { text += chunk; } });
  screen.signal(result.state.signal, { ...result.state, members: 1, piecesDone: 0, piecesTotal: 0, minutes: 0 });
  expect(text).toContain('[Q3] May I open the preview?');
  expect(text).not.toContain('Recommended:');
});

it('rejects a displayed revision after an effect change leaves the recommendation text intact', () => {
  setup();
  const id = ask({ recommended: 'Use delivery' });
  const before = journal().at(-1).seq;
  ask({ revises: id, recommended: 'Use delivery', dependants: ['T2'] });
  const after = journal().at(-1).seq;
  const given = reply(id, { action: 'accept_recommendation', questionSeq: before });
  expect(apply(given).state).toBe('conflict');
  expect(apply({ ...given, questionSeq: after }).state).toBe('applied');
  expect(apply({ ...given, questionSeq: after }).state).toBe('replayed');
  expect(apply(given).state).toBe('conflict');
});

it.each([
  ['omitted', given => { delete given.questionSeq; }], ['legacy shape', given => { delete given.questionSeq; delete given.action; }],
  ['old sequence', (given, before) => { given.questionSeq = before; }], ['next sequence', given => { given.questionSeq += 1; }],
])('changes nothing for a command with the %s, also when it is sent again', (_name, damage) => {
  setup();
  const id = ask({ recommended: 'Use delivery' });
  const before = journal().at(-1).seq;
  ask({ revises: id, recommended: 'Use delivery', dependants: ['T2'] });
  const sent = given => {
    const { via, ...input } = given;
    return apply({ ...readCommand('recovery.answer', { ...input, workflowRunId: link.workflowRunId, crewRunId: run.runId }).args, via });
  };
  const current = reply(id);
  const wrong = { ...current };
  damage(wrong, before);
  const rows = journal();
  expect(sent(wrong).state).toBe('conflict');
  expect(journal()).toEqual(rows);
  expect(open()).toHaveLength(1);
  expect(sent(current).state).toBe('applied');
  expect(sent(current).state).toBe('replayed');
  expect(sent(wrong).state).toBe('conflict');
});

it('keeps the full scope when valid long target IDs exceed the repair detail limit', () => {
  const ids = Array.from({ length: 100 }, (_, index) => `${index}-${'checkout'.repeat(24)}`);
  setup('owner-v1', ids);
  const targets = ids.slice(0, 50);
  const dependants = ids.slice(50);
  const id = ask({ targets, dependants });
  expect(journal().at(-1)).toMatchObject({ subject: id, body: { targets, dependants } });
});

it('records superseded questions and refuses their answers after a brief with another request', () => {
  const { rebrief } = setup();
  const id = ask({ kind: 'intake', question: 'What should checkout change, and what result do you expect?', targets: ['request'] });
  rebrief('Finish checkout and the receipt');
  expect(journal().at(-1)).toMatchObject({ kind: 'owner_superseded', subject: id, body: { generation: 1 } });
  expect(apply(reply(id)).state).toBe('conflict');
  expect(open()).toEqual([]);
});

it.each(['intake', 'behaviour', 'acceptance', 'permission', 'conflict', 'expansion'])(
  'requires an exact host answer for %s and leaves repair counters alone',
  kind => {
    setup();
    board.setRun(run.runId, { reopened: 2 });
    const id = ask({ kind });
    expect(() => board.answer(run.runId, { ids: [id], text: 'Yes', note: 'Yes' })).toThrow(/protected/);
    expect(apply(reply(id, { action: 'accept_recommendation' })).state).toBe('conflict');
    expect(apply(reply(id)).state).toBe('applied');
    expect(board.read(run.runId).run.reopened).toBe(2);
  },
);
