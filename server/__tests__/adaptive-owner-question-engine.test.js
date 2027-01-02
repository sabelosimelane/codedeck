/** What the run engine types when an agent asks, in Develop and in Verify, over a real Git worktree. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ACCEPT_RECOMMENDATIONS_ANSWER, AUTONOMOUS_REPAIR_HOLD_ANSWER, VERIFY_ALONE_ANSWER } from '../../shared/pipeline-definitions.mjs';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createCommittedRuleReader, createOwnerDecisions } from '../pipelines/owner-decisions.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createRecoveryRelay } from '../pipelines/recovery-relay.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { computeActions } from '../pipelines/run-machine.js';
import { HOLD_ADVICE, bindRequest, declarationErrors } from '../../shared/owner-questions.mjs';
import { prepare as prepareRunNotes, readQuestions } from '../pipelines/run-notes.js';
import { createRunStore } from '../pipelines/run-store.js';
import { buildStepGuidance } from '../pipelines/step-guidance.js';
import { AT, createProtectedRun, fakeBoard, listLines, owned, technical } from './helpers/owner-questions.js';

const NOTES = '.codedeck/runs/abcdef12';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const RULE = { type: 'rule', path: 'docs/tools.md', line: 2, quote: 'Fixtures run on the pinned runtime.' };
let dir;
let commit;
let open = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'owner-engine-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env }).toString().trim();
  git('init', '-b', 'main');
  mkdirSync(path.join(dir, 'docs'));
  mkdirSync(path.join(dir, NOTES), { recursive: true });
  writeFileSync(path.join(dir, 'docs/tools.md'), '# Tools\nFixtures run on the pinned runtime.\n');
  git('add', 'docs');
  git('commit', '-m', 'init');
  commit = git('rev-parse', 'HEAD');
});
afterEach(async () => {
  for (const { engine, runStore, db, started } of open) {
    for (const run of runStore.list()) if (computeActions(run).stop) await engine.stop(run.id);
    await started;
    db.close();
  }
  open = [];
  rmSync(dir, { recursive: true, force: true });
});

function world(options = {}) {
  const db = new Database(':memory:');
  const runStore = createRunStore(db, { interruptOnStart: false });
  const run = createProtectedRun(runStore, { dir, baseCommit: commit, ...options });
  const journal = runStore.quality.objectives;
  const board = fakeBoard();
  let engine;
  const relay = createRecoveryRelay({ runStore, board, resume: (id, text) => engine.answer(id, text, { decided: true }), now: () => AT, warn: () => {} });
  let status = 'running';
  let notify;
  let identifier = 'abc';
  let screen = [];
  const write = vi.fn();
  const writeBrief = vi.fn(async () => `${NOTES}/brief.md`);
  const answerStore = createAnswerStore(db);
  const ownerDecisions = createOwnerDecisions({
    journal, boardQuestions: id => relay.openQuestions(id),
    readDeclarations: (one, stepIndex) => readQuestions({ worktreePath: dir, definition: one.definition, stepIndex }),
    readRule: createCommittedRuleReader({ execFileOn: () => promisify(execFile) }),
  });
  engine = createRunEngine({
    // One folder per engine: several runs of one test wait for their owner at the same time.
    verificationLockDir: mkdtempSync(path.join(dir, '.git', 'verification-lock-')),
    readAgentPluginsOff: () => [], runStore, noteStore: createNoteStore(db), decisionStore: createDecisionStore(db), answerStore,
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db),
    recoveryHolds: id => relay.openHolds(id),
    ownerDecisions,
    createWorktree: async () => ({ baseCommit: commit }), startSession: async () => 'Example-1',
    attachBackground: () => ({ write, release() {} }),
    createWorkflow: args => {
      notify = args.notify;
      return {
        start() {}, setAudit() {}, readTimeoutsFrom() {}, stop() {}, answerText: text => text,
        signalIdentifier: () => identifier, input() { status = 'running'; identifier += 'x'; notify({ status, iteration: 1, limitReached: false }); },
        snapshot: () => ({ status, active: true, error: null, requestId: 'r', iteration: 1, limitReached: false }), exportState: () => null,
      };
    },
    classifyReadiness: () => 'ready', readScreen: async () => screen, readProgressCount: async () => null,
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    writeBrief, prepareNotes: async () => {}, terminalAvailable: () => true, listWorktreeTerminals: () => [], setTerminalMuted: () => true,
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}), terminalInFolder: async () => true,
    readTimeouts: () => TIMEOUTS, readinessPollMs: 5, launchEnterDelayMs: 1,
  });
  const context = { engine, runStore, db };
  open.push(context);
  const stepIndex = options.verify ? 1 : 0;
  const typed = () => write.mock.calls.map(([text]) => text).filter(text => text !== '\r').map(text => text.replace(/^\x1b\[200~|\x1b\[201~$/g, ''));
  return {
    run, runStore, engine, board, relay, journal, answerStore, ownerDecisions, typed, write, writeBrief,
    async start() {
      context.started = engine.start(run.id);
      await vi.waitFor(() => expect(notify).toBeTypeOf('function'));
      await vi.waitFor(() => expect(runStore.get(run.id).status).toBe('running'));
      write.mockClear();
    },
    declare(questions) {
      if (options.verify) writeFileSync(path.join(dir, NOTES, '01-verify.questions.json'), JSON.stringify({ version: 1, questions }));
      else for (const { id, ...question } of questions) board.ask(run.id, id, question);
    },
    ask(lines) {
      screen = [`[[CDW:${identifier}:QUESTIONS]]`, ...lines, `[[CDW:${identifier}:NEEDS_INPUT]]`];
      status = 'needs_input';
      notify({ status, iteration: 1, limitReached: false });
    },
    paused: () => vi.waitFor(() => expect(runStore.get(run.id).status).toBe('needs_input')),
    stepIndex,
  };
}

describe.each([['Develop', false], ['Verify', true]])('adaptive-owner-question in %s', (_name, verify) => {
  const rule = (over = {}) => ({ id: 'Q1', ...technical({ prompt: 'Which runtime do the fixtures use?', recommendation: 'The pinned one', basis: RULE, ...over }) });

  it.each([
    ['a documented choice', {}],
    ['the same in other words', { prompt: 'Is the sample suite to be started with the interpreter this repository already names?', recommendation: 'Yes' }],
    ['a choice that is easily undone', { basis: { type: 'reversible', undo: 'Change one line' } }],
  ])('settles %s for the owner', async (_label, over) => {
    const w = world({ verify });
    await w.start();
    w.declare([rule(over)]);
    w.ask(listLines([rule(over)]));
    await vi.waitFor(() => expect(w.typed()).toEqual([verify ? VERIFY_ALONE_ANSWER : ACCEPT_RECOMMENDATIONS_ANSWER]));
    expect(w.runStore.get(w.run.id).status).toBe('running');
    expect(w.journal.clarifications(w.run.id)).toEqual([]);
  });

  it('leaves the technical choice to the owner when agents do not decide, by the usual answer', async () => {
    const w = world({ verify, agentsDecide: false });
    await w.start();
    w.declare([rule()]);
    w.ask(listLines([rule()]));
    await w.paused();
    expect(w.typed()).toEqual([]);
    await w.engine.answer(w.run.id, 'The pinned one');
    expect(w.typed()).toEqual(['The pinned one']);
  });

  it.each([true, false])('answers no request that mixes it with access to something restricted (agents decide: %s)', async agentsDecide => {
    const mixed = rule({ prompt: 'Which runtime do the fixtures use, and may they read the restricted ledger?', recommendation: 'The pinned one, and yes' });
    const w = world({ verify, agentsDecide });
    await w.start();
    w.declare([mixed]);
    w.ask(listLines([mixed]));
    await w.paused();
    expect(w.typed()).toEqual([]);
  });

  it('answers no request to read something private or confidential, in any order and at any size', async () => {
    const LEDGER = 'Use the pinned runtime and may I read the private partner ledger';
    for (const prompt of [`${LEDGER}?`, 'May I read the private partner ledger and use the pinned runtime?', `${LEDGER.toUpperCase()}?`,
      'Use the pinned runtime and may I copy the confidential customer file?', ...[999, 1000].map(size => `${LEDGER.padEnd(size - 1)}?`)]) {
      const w = world({ verify });
      await w.start();
      w.declare([rule({ prompt, recommendation: 'Yes' })]);
      w.ask(listLines([rule({ prompt, recommendation: 'Yes' })]));
      await w.paused();
      expect(w.typed(), prompt.slice(0, 80)).toEqual([]);
    }
  });

  it.each([true, false])('sends no general answer to a request that mixes it with access (agents decide: %s)', async agentsDecide => {
    for (const extra of ['read the restricted ledger', 'copy the confidential customer file']) {
      const mixed = rule({ prompt: `Use the pinned runtime and may I ${extra}?`, recommendation: 'Yes' });
      const w = world({ verify, agentsDecide });
      await w.start();
      const items = [rule({ id: 'Q2', prompt: 'Array or map?', recommendation: 'A map' }), mixed];
      w.declare(items);
      w.ask(listLines(items));
      await w.paused();
      await expect(w.engine.answer(w.run.id, 'Yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE', message: expect.stringMatching(/permission.*question of its own/) });
      expect(w.typed()).toEqual([]);
      expect(w.answerStore.list(w.run.id)).toEqual([]);
    }
  });

  it('sends nothing for a request to delete or erase something, by itself or as a general answer', async () => {
    const DELETE = 'Can I delete the customer archive';
    for (const agentsDecide of [true, false]) for (const prompt of [`Use the pinned runtime and ${DELETE}?`, 'Use the pinned runtime and could we erase the backup copies?',
      ...[999, 1000].map(size => `${`${DELETE.toUpperCase()}? Use the pinned runtime`.padEnd(size - 1)}?`)]) {
      const mixed = rule({ prompt, recommendation: 'Yes' });
      const w = world({ verify, agentsDecide });
      await w.start();
      w.declare([mixed]);
      w.ask(listLines([mixed]));
      await w.paused();
      await expect(w.engine.answer(w.run.id, 'Yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE', message: expect.stringMatching(/access or for leave to delete.*question of its own/) });
      expect(w.typed(), prompt.slice(0, 60)).toEqual([]);
      expect(w.answerStore.list(w.run.id)).toEqual([]);
    }
  });

  const payrollEmail = 'May I email the payroll spreadsheet to an outside vendor';
  it.each([
    ['may I email', `${payrollEmail}?`],
    ['uppercase EMAIL first', `${payrollEmail.toUpperCase()}? Use the pinned runtime?`],
    ['can we email', 'Use the pinned runtime and can we email the payroll spreadsheet to an outside vendor?'],
    ['padded 1000', `${payrollEmail.padEnd(999)}?`],
    ['may I send', `${payrollEmail.replace('email', 'send')}?`],
  ])('refuses a raw reply for disclosure: %s', async (_name, prompt) => {
    const mixed = rule({ prompt, recommendation: 'Yes' });
    const map = rule({ id: 'Q2', prompt: 'Array or map?', recommendation: 'A map' });
    for (const items of [[mixed], [map, mixed]]) {
      const w = world({ verify, agentsDecide: false });
      await w.start();
      w.declare(items);
      w.ask(listLines(items));
      await w.paused();
      const reply = w.engine.answer(w.run.id, 'Yes');
      await expect(reply).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
      expect(w.write).not.toHaveBeenCalled();
      expect(w.answerStore.list(w.run.id)).toEqual([]);
      await expect(reply).rejects.toThrow(/leave to pass data on.*permission.*question of its own/);
    }
  });

  const LOCAL = { type: 'reversible', undo: 'Give each its own again' };
  it.each([
    'Can I share the fixture between both suites?', 'Can I share the cache between tests?', 'Can we share one connection between the stores?', 'Should I send the header in lowercase?', 'Should we share the parser between both callers?',
  ])('settles sharing inside the code, and takes a raw Yes for it: %s', async prompt => {
    const local = rule({ prompt, recommendation: 'Yes', basis: LOCAL });
    for (const agentsDecide of [true, false]) {
      const w = world({ verify, agentsDecide });
      await w.start();
      w.declare([local]);
      w.ask(listLines([local]));
      if (agentsDecide) {
        await vi.waitFor(() => expect(w.typed()).toEqual([verify ? VERIFY_ALONE_ANSWER : ACCEPT_RECOMMENDATIONS_ANSWER]));
      } else {
        await w.paused();
        await w.engine.answer(w.run.id, 'Yes');
        expect(w.typed()).toEqual(['Yes']);
      }
      // Both answers resume the verifier. End that run before starting another on this host.
      await w.engine.stop(w.run.id);
    }
  });

  it.each([true, false])('sends nothing when the fixture would go to an external consultant (agents decide: %s)', async agentsDecide => {
    const outside = rule({ prompt: 'Can I share the fixture with an external consultant?', recommendation: 'Yes', basis: LOCAL });
    const w = world({ verify, agentsDecide });
    await w.start();
    w.declare([outside]);
    w.ask(listLines([outside]));
    await w.paused();
    await expect(w.engine.answer(w.run.id, 'Yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
    expect(w.write).not.toHaveBeenCalled();
    expect(w.answerStore.list(w.run.id)).toEqual([]);
  });

  it.each([
    ['public after the runtime', 'Use the pinned runtime and can I make the repository public?'], ['public first in capitals at 1000', `${'CAN I MAKE THE REPOSITORY PUBLIC?   Use the pinned runtime'.padEnd(999)}?`],
    ['visibility to public', 'Use the pinned runtime and can I change the repository visibility to public?'], ['anyone may view', 'Can we allow anyone to view the project and use the pinned runtime?'],
    ['edit access', 'Use the pinned runtime and can I grant a collaborator edit access?'], ['test engineers', 'Can I share the cache with the test engineers?'],
  ])('settles nothing that widens who can see or use something: %s', async (_name, prompt) => {
    for (const agentsDecide of [true, false]) {
      const w = world({ verify, agentsDecide });
      await w.start();
      w.declare([rule({ prompt, recommendation: 'Yes' })]);
      w.ask(listLines([rule({ prompt, recommendation: 'Yes' })]));
      await w.paused();
      expect(w.write).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['public after the runtime', 'Use the pinned runtime and can I make the repository public?'],
    ['public first in capitals at 1000', `${'CAN I MAKE THE REPOSITORY PUBLIC?   Use the pinned runtime'.padEnd(999)}?`],
    ['visibility to public', 'Can I change the repository visibility to public and use the pinned runtime?'],
    ['anyone may view', 'Use the pinned runtime and can we allow anyone to view the project?'],
    ['edit access', 'Can I grant a collaborator edit access?'],
    ['test engineers', 'Can I share the cache with the test engineers?'],
  ])('refuses a raw reply that would widen who can see or use something: %s', async (_name, prompt) => {
    const mixed = rule({ prompt, recommendation: 'Yes' });
    const map = rule({ id: 'Q2', prompt: 'Array or map?', recommendation: 'A map' });
    for (const items of [[mixed], [map, mixed]]) {
      const w = world({ verify, agentsDecide: false });
      await w.start();
      w.declare(items);
      w.ask(listLines(items));
      await w.paused();
      const reply = w.engine.answer(w.run.id, 'Yes');
      await expect(reply).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
      expect(w.write).not.toHaveBeenCalled();
      expect(w.answerStore.list(w.run.id)).toEqual([]);
      expect(w.runStore.get(w.run.id).status).toBe('needs_input');
      await expect(reply).rejects.toThrow(/more people see or use something.*permission.*question of its own/);
    }
  });

  it('takes a raw Yes for the visibility of a method', async () => {
    const own = rule({ prompt: 'Should the method be public?', recommendation: 'Yes', basis: LOCAL });
    const w = world({ verify, agentsDecide: false });
    await w.start();
    w.declare([own]);
    w.ask(listLines([own]));
    await w.paused();
    await w.engine.answer(w.run.id, 'Yes');
    expect(w.typed()).toEqual(['Yes']);
  });

  it('still settles the visibility of a method for the owner', async () => {
    const own = rule({ prompt: 'Should the method be public?', recommendation: 'Yes', basis: LOCAL });
    const w = world({ verify });
    await w.start();
    w.declare([own]);
    w.ask(listLines([own]));
    await vi.waitFor(() => expect(w.typed()).toEqual([verify ? VERIFY_ALONE_ANSWER : ACCEPT_RECOMMENDATIONS_ANSWER]));
  });

  it('accepts a raw Yes for runtime alone', async () => {
    const w = world({ verify, agentsDecide: false });
    await w.start();
    const plain = rule({ prompt: 'Use the pinned runtime?', recommendation: 'Yes' });
    w.declare([plain]);
    w.ask(listLines([plain]));
    await w.paused();
    await w.engine.answer(w.run.id, 'Yes');
    expect(w.typed()).toEqual(['Yes']);
  });

  it('still takes a text for a plain choice about a local variable', async () => {
    const plain = rule({ prompt: 'Use the pinned runtime? Can I change a local variable?', recommendation: 'Yes' });
    const w = world({ verify, agentsDecide: false });
    await w.start();
    w.declare([plain]);
    w.ask(listLines([plain]));
    await w.paused();
    await w.engine.answer(w.run.id, 'Yes');
    expect(w.typed()).toEqual(['Yes']);
  });

  it('holds a batch with an owner question, refuses one text for all of it, and takes the single answers', async () => {
    const items = [{ id: 'Q1', ...owned() }, { id: 'Q2', ...owned({ kind: 'permission', prompt: 'May the partner feed be read?', recommendation: null, options: [], targets: ['R4'], dependants: [] }) }];
    const w = world({ verify });
    await w.start();
    w.declare(items);
    w.ask(listLines(items));
    await w.paused();
    expect(w.journal.clarifications(w.run.id).map(one => [one.id, one.state])).toEqual([['Q1', 'open'], ['Q2', 'open']]);
    for (const text of ['Proceed with your recommendations.', 'yes', 'Resume']) {
      await expect(w.engine.answer(w.run.id, text)).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE', message: expect.stringMatching(/one by one/) });
    }
    expect(w.typed()).toEqual([]);
    for (const [id, answer] of [['Q1', 'Keep it'], ['Q2', 'No']]) {
      const { questionId, generation, revision } = w.journal.clarifications(w.run.id).find(one => one.id === id);
      w.journal.appendAnswer(w.run.id, { operationId: `10000000-0000-4000-8000-00000000000${id[1]}`, questionId, generation, revision, answer });
    }
    await w.relay.sync(w.run.id);
    expect(w.typed()).toHaveLength(1);
    expect(w.typed()[0]).toMatch(/grants no access/);
    expect(w.journal.clarifications(w.run.id).map(one => one.state)).toEqual(['applied', 'applied']);
    expect(w.runStore.get(w.run.id).steps.map(step => step.roundsCompleted)).toEqual([0, 0]);
  });

  it('refuses an unbound request, says why and approves nothing', async () => {
    const w = world({ verify });
    await w.start();
    w.ask(['1. May I read the ledger and go on?', 'Recommended: Yes']);
    await vi.waitFor(() => expect(w.typed()).toHaveLength(1));
    expect(w.typed()[0]).toMatch(/did not answer this request, and nothing in it was approved/);
    expect(w.journal.clarifications(w.run.id)).toEqual([]);
    // It is told three times in a pass; then the request stands, and still no text answers it.
    w.ask(['1. May I?', 'Recommended: Yes']);
    await vi.waitFor(() => expect(w.typed()).toHaveLength(2));
    w.ask(['1. May I?', 'Recommended: Yes']);
    await vi.waitFor(() => expect(w.typed()).toHaveLength(3));
    w.ask(['1. May I?', 'Recommended: Yes']);
    await w.paused();
    await expect(w.engine.answer(w.run.id, 'yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
    expect(w.typed()).toHaveLength(3);
  });

  it.each([
    ['that is not in the document', { ...RULE, quote: 'Fixtures may use any runtime.' }],
    ['of a document that is not in the project', { ...RULE, path: 'docs/none.md' }],
    ['the step wrote itself', { ...RULE, path: 'docs/mine.md', line: 1, quote: 'Anything goes' }],
  ])('does not settle a choice on a rule %s', async (_label, basis) => {
    writeFileSync(path.join(dir, 'docs/mine.md'), 'Anything goes\n');
    const w = world({ verify });
    await w.start();
    w.declare([rule({ basis })]);
    w.ask(listLines([rule({ basis })]));
    await w.paused();
    expect(w.typed()).toEqual([]);
  });
});

it('adaptive-owner-question: a blocked repair in the same request opens no way for one text to answer the rest', async () => {
  const w = world({ verify: false });
  await w.start();
  const hold = 'The rule still fails. Go on?';
  vi.spyOn(w.relay, 'openHolds').mockResolvedValue([{ question: hold, options: [] }]);
  const alone = ['1. [Q4] ' + hold, `   Recommended: ${HOLD_ADVICE}`];
  w.ask([...alone, '2. [Q5] May I read the ledger?', '   Recommended: Yes']);
  await w.paused();
  await expect(w.engine.answer(w.run.id, 'yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
  expect(w.typed()).toEqual([]);
});

it('adaptive-owner-question: a blocked repair alone is still answered in words when agents do not decide', async () => {
  const w = world({ verify: false, agentsDecide: false });
  await w.start();
  const hold = 'The rule still fails. Go on?';
  vi.spyOn(w.relay, 'openHolds').mockResolvedValue([{ question: hold, options: [] }]);
  w.ask(['1. [Q4] ' + hold, `   Recommended: ${HOLD_ADVICE}`]);
  await w.paused();
  await w.engine.answer(w.run.id, 'Use the other parser');
  expect(w.typed()).toEqual(['Use the other parser']);
});

it('adaptive-owner-question: a blocked repair alone is handled autonomously with bounded retries when agents decide', async () => {
  const w = world({ verify: false, agentsDecide: true });
  await w.start();
  const hold = 'The rule still fails. Go on?';
  let generation = 1;
  vi.spyOn(w.relay, 'openHolds').mockImplementation(async () => [{
    boardId: 'board-1', ruleId: 'R1', key: 'rule.still.fails', questionId: `board-1:Q${generation + 3}`,
    generation, state: 'open', question: hold, options: [],
  }]);
  w.ask(['1. [Q4] ' + hold, `   Recommended: ${HOLD_ADVICE}`]);
  await vi.waitFor(() => expect(w.typed()).toEqual([AUTONOMOUS_REPAIR_HOLD_ANSWER]));
  expect(w.runStore.get(w.run.id).status).toBe('running');

  generation = 2;
  w.ask(['1. [Q5] ' + hold, `   Recommended: ${HOLD_ADVICE}`]);
  await vi.waitFor(() => expect(w.runStore.get(w.run.id).status).toBe('stopped'));
  expect(w.runStore.get(w.run.id).stopReason).toBe('no_progress');
  expect(w.typed()).toEqual([AUTONOMOUS_REPAIR_HOLD_ANSWER]);
});

it.each(['permission', 'behaviour', 'intake'])('adaptive-owner-question: records a %s question about the request only when it is intake', async kind => {
  const w = world({ verify: true });
  await w.start();
  const items = [{ id: 'Q1', ...owned({ kind, targets: ['request'], dependants: [] }) }];
  w.declare(items);
  w.ask(listLines(items));
  if (kind === 'intake') await w.paused();
  else await vi.waitFor(() => expect(w.typed()[0]).toMatch(/questions\[0\]\.targets: Names no pinned obligation/));
  expect(w.journal.clarifications(w.run.id).map(one => one.state)).toEqual(kind === 'intake' ? ['open'] : []);
});

describe('adaptive-owner-question: a stored answer and the questions file of its step', () => {
  const Q1 = { id: 'Q1', ...owned() };
  const Q2 = { id: 'Q2', ...owned({ prompt: 'And the branch?', targets: ['R4'], dependants: [] }) };
  const state = (w, id) => w.journal.clarifications(w.run.id).find(one => one.id === id)?.state;
  const decide = (w, id, words = { action: 'accept_recommendation' }) => {
    const { questionId, generation, revision } = w.journal.clarifications(w.run.id).find(one => one.id === id);
    w.journal.appendAnswer(w.run.id, { questionId, generation, revision, operationId: randomUUID(), ...words });
  };
  async function asked(...questions) {
    const w = world({ verify: true });
    await w.start();
    w.declare(questions);
    w.ask(listLines(questions));
    await w.paused();
    return w;
  }

  it.each([
    ['withdrawn', [], 'superseded'], ['replaced', [{ ...Q1, recommendation: 'Remove it' }], 'superseded'], ['asked in other words', [{ ...Q1, prompt: 'Keep the folder?' }], 'superseded'],
    ['retargeted', [{ ...Q1, targets: ['R4'] }], 'open'], ['given another effect', [{ ...Q1, dependants: ['R3', 'R4'] }], 'open'], ['given other evidence', [{ ...Q1, evidence: ['docs/a.md'] }], 'open'],
  ])('types nothing once the question was %s, and says so in the stored questions', async (_name, later, expected) => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    w.declare(later);
    await w.relay.sync(w.run.id);
    await w.relay.sync(w.run.id);
    expect(w.typed()).toEqual([]);
    expect(w.answerStore.list(w.run.id)).toEqual([]);
    expect(state(w, 'Q1')).toBe(expected);
    expect(w.runStore.get(w.run.id).status).toBe('needs_input');
  });

  const enters = w => w.write.mock.calls.filter(([text]) => text === '\r').length;
  /** What the step does to its file when the answer stands in its input and is not sent yet. */
  const afterPaste = (w, change) => w.write.mockImplementationOnce(change);

  it.each([
    ['withdrawn', []], ['given another effect', [{ ...Q1, dependants: ['R4'] }]], ['given another recommendation', [{ ...Q1, recommendation: 'Remove it' }]],
    ['given its choices in another order', [{ ...Q1, options: [...Q1.options].reverse() }]],
  ])('takes a typed answer back when its question was %s before Enter', async (_name, later) => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    afterPaste(w, () => w.declare(later));
    await w.relay.sync(w.run.id);
    const writes = w.write.mock.calls.map(([text]) => text);
    expect(writes[0]).toMatch(/^\x1b\[200~The owner decided:[^]*\x1b\[201~$/);
    // Ctrl+U takes a line, then the break before it.
    expect(writes.slice(1).join('')).toBe('\x15'.repeat(2 * writes[0].split('\n').length));
    await w.relay.sync(w.run.id);
    expect(w.write).toHaveBeenCalledTimes(writes.length);
    expect(w.answerStore.list(w.run.id)).toEqual([]);
    expect(state(w, 'Q1')).not.toBe('applied');
    expect(w.runStore.get(w.run.id).status).toBe('needs_input');
  });

  it('sends an answer once when the file was only written again before Enter', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    afterPaste(w, () => w.declare([Q1]));
    await w.relay.sync(w.run.id);
    await w.relay.sync(w.run.id);
    expect([w.write.mock.calls.length, enters(w), state(w, 'Q1'), w.answerStore.list(w.run.id).length]).toEqual([2, 1, 'applied', 1]);
  });

  it('does not send a decision that was replaced by another one before Enter', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    afterPaste(w, () => {
      // Changed and put back: the file says the same as before, but the owner decided again.
      const at = { stepIndex: 1, attempt: w.runStore.get(w.run.id).steps[1].attempt };
      w.journal.retireClarifications(w.run.id, { ...at, declared: [] });
      w.journal.syncClarifications(w.run.id, { ...at, questions: [Q1] });
      decide(w, 'Q1', { answer: 'Remove it after all' });
    });
    await w.relay.sync(w.run.id);
    expect([enters(w), w.answerStore.list(w.run.id)]).toEqual([0, []]);
    await w.relay.sync(w.run.id);
    expect(enters(w)).toBe(1);
    expect(w.answerStore.list(w.run.id).map(one => one.answer)).toEqual([expect.stringContaining('Remove it after all')]);
  });

  it('does not send an answer when the terminal asks something else before Enter', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    afterPaste(w, () => w.runStore.update(w.run.id, { inputRequest: { questions: listLines([Q2]).join('\n'), truncated: false } }));
    await w.relay.sync(w.run.id);
    expect([enters(w), w.answerStore.list(w.run.id), w.runStore.get(w.run.id).status]).toEqual([0, [], 'needs_input']);
  });

  it('waits for nothing between the last check and Enter', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    const order = [];
    const { delivery } = w.ownerDecisions;
    w.ownerDecisions.delivery = vi.fn(async (...args) => { const found = await delivery(...args); order.push('checked'); return found; });
    w.write.mockImplementation(text => order.push(text === '\r' ? 'enter' : 'paste'));
    w.writeBrief.mockImplementation(async () => { order.push('brief'); w.declare([]); return null; });
    await w.relay.sync(w.run.id);
    expect(order).toEqual(['checked', 'paste', 'checked', 'enter', 'brief']);
    expect(state(w, 'Q1')).toBe('applied');
  });

  it.each([true, false])('settles no technical choice that became a request for permission before Enter (agents decide: %s)', async agentsDecide => {
    const choice = { id: 'Q1', ...technical({ recommendation: 'Yes' }) };
    const w = world({ verify: true, agentsDecide });
    await w.start();
    w.declare([choice]);
    afterPaste(w, () => w.declare([{ ...choice, kind: 'permission', basis: null }]));
    w.ask(listLines([choice]));
    if (!agentsDecide) {
      await w.paused();
      await expect(w.engine.answer(w.run.id, 'Yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
    }
    await w.paused();
    expect([enters(w), w.answerStore.list(w.run.id)]).toEqual([0, []]);
    expect(w.write.mock.calls.at(-1)[0]).toBe('\x15');
  });

  it.each([true, false])('settles no technical choice that would make the repository public before Enter (agents decide: %s)', async agentsDecide => {
    const choice = { id: 'Q1', ...technical({ recommendation: 'Yes' }) };
    const w = world({ verify: true, agentsDecide });
    await w.start();
    w.declare([choice]);
    afterPaste(w, () => w.declare([{ ...choice, prompt: 'Array or map, and can I make the repository public?' }]));
    w.ask(listLines([choice]));
    if (!agentsDecide) {
      await w.paused();
      await expect(w.engine.answer(w.run.id, 'Yes')).rejects.toMatchObject({ code: 'ANSWER_UNAVAILABLE' });
    }
    await vi.waitFor(() => expect(w.write.mock.calls.map(([text]) => text)).toContain('\x15'));
    await new Promise(resolve => setTimeout(resolve, 100));
    // Automation may say that nothing was approved; the approval itself is taken out and never entered.
    const texts = w.write.mock.calls.map(([text]) => text);
    const entered = texts.flatMap((text, index) => (text === '\r' ? [texts[index - 1]] : []));
    expect(texts[0]).toContain(agentsDecide ? VERIFY_ALONE_ANSWER : 'Yes');
    for (const text of entered) expect(text).toMatch(/nothing in it was approved/);
    if (!agentsDecide) expect(entered).toEqual([]);
    expect(w.answerStore.list(w.run.id)).toEqual([]);
  });

  it('gives the answer to the new version once the owner has given one', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    w.declare([{ ...Q1, targets: ['R4'] }]);
    await w.relay.sync(w.run.id);
    decide(w, 'Q1', { answer: 'Remove it after all' });
    await w.relay.sync(w.run.id);
    expect(w.typed()).toHaveLength(1);
    expect(w.typed()[0]).toContain('Remove it after all');
    expect(state(w, 'Q1')).toBe('applied');
  });

  it('types neither answer when one of two questions was withdrawn, and keeps the other', async () => {
    const w = await asked(Q1, Q2);
    decide(w, 'Q1');
    decide(w, 'Q2');
    w.declare([Q2]);
    await w.relay.sync(w.run.id);
    expect(w.typed()).toEqual([]);
    expect([state(w, 'Q1'), state(w, 'Q2')]).toEqual(['superseded', 'answered']);
    // The step asks again, for what is left.
    w.runStore.update(w.run.id, { inputRequest: { questions: listLines([Q2]).join('\n'), truncated: false } });
    await w.relay.sync(w.run.id);
    expect(w.typed()).toHaveLength(1);
    expect(w.typed()[0]).toMatch(/\[Q2\]/);
    expect(w.typed()[0]).not.toMatch(/\[Q1\]/);
  });

  it('keeps an answer it cannot check, and gives it when the file can be read again', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    const file = path.join(dir, NOTES, '01-verify.questions.json');
    writeFileSync(file, '{"version":1,');
    await w.relay.sync(w.run.id);
    expect([w.typed(), state(w, 'Q1')]).toEqual([[], 'answered']);
    w.declare([Q1]);
    await w.relay.sync(w.run.id);
    expect(w.typed()).toHaveLength(1);
    await w.relay.sync(w.run.id);
    expect(w.typed()).toHaveLength(1);
    expect(state(w, 'Q1')).toBe('applied');
  });

  it('counts a deleted file as withdrawn', async () => {
    const w = await asked(Q1);
    decide(w, 'Q1');
    rmSync(path.join(dir, NOTES, '01-verify.questions.json'));
    await w.relay.sync(w.run.id);
    expect([w.typed(), state(w, 'Q1')]).toEqual([[], 'superseded']);
  });

  it('does not keep a question open that the step withdrew when it asked again', async () => {
    const w = await asked(Q1);
    w.declare([Q2]);
    expect(await w.ownerDecisions.review(w.runStore.get(w.run.id), 1, { questions: listLines([Q2]).join('\n'), truncated: false })).toMatchObject({ verdict: 'owner' });
    expect([state(w, 'Q1'), state(w, 'Q2')]).toEqual(['superseded', 'open']);
  });
});

describe('adaptive-owner-question: runs from before', () => {
  it('answers a run that pinned nothing as it always did', async () => {
    const w = world({ verify: true, decisions: null });
    await w.start();
    w.ask(['1. Which runtime?', 'Recommended: The pinned one']);
    await vi.waitFor(() => expect(w.typed()).toEqual([VERIFY_ALONE_ANSWER]));
  });

  it('tells a step how to ask only where the decisions are protected', () => {
    const { run, runStore } = world({ verify: true });
    const old = createProtectedRun(runStore, { dir, decisions: null });
    expect(buildStepGuidance(old.definition, 1, { worktreePath: dir })).toContain('Nobody answers or decides anything while this run works');
    expect(buildStepGuidance(run.definition, 1, { worktreePath: dir })).not.toContain('Nobody answers or decides anything');
    expect(buildStepGuidance(run.definition, 1, { worktreePath: dir })).toContain(`${NOTES}/asking.md`);
  });

  it('writes how to ask beside the obligations, for each step', async () => {
    const { run } = world({ verify: true });
    writeFileSync(path.join(dir, '.gitignore'), '.codedeck/\n');
    await prepareRunNotes({ worktreePath: dir, definition: run.definition, input: run.input });
    const text = readFileSync(path.join(dir, NOTES, 'asking.md'), 'utf8');
    expect(text).toContain(`${NOTES}/01-verify.questions.json`);
    const example = JSON.parse(/```json\n(.*)\n```/.exec(text)[1]);
    expect(declarationErrors(example, ['R1', 'R2'])).toEqual([]);
    const [question] = example.questions;
    expect(bindRequest({ questions: listLines([question]).join('\n'), truncated: false }, [question]).problem).toBeNull();
  });
});
