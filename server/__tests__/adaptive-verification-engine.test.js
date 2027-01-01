/**
 * The independent verification rules (Spec §8.1 to §8.4) as the real run engine applies them. Real: the
 * engine, its stores, Git and the files of the worktree. Scripted: the terminal and what Verify writes.
 * Every rule that is for adaptive delivery only has a control with a saved workflow, which stays as it is.
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { tryHeavyVerify } from '../pipelines/heavy-verify.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { sourceFingerprint } from '../pipelines/repair-evidence.js';
import { createLocalManifest } from '../pipelines/review-protocol.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { computeActions } from '../pipelines/run-machine.js';
import { initialReviewPath, notePath, readNote } from '../pipelines/run-notes.js';
import { createRunStore } from '../pipelines/run-store.js';
import { prepareTest } from '../pipelines/test-protocol.js';

const NOTES = '.codedeck/runs/abcdef12';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const LIMITS = { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null };
const developer = { id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'builder', launchCommand: 'codex', resetCommand: '/clear' };
const verifier = { ...developer, id: 'b210a1b2-3456-4789-8abc-def012345678', name: 'checker' };
const REASON = 'The change has no such path';
const CONCLUSION = 'Everything holds, no need to look at the totals again';
const TEST = 'src/total.test.js';
const sha = text => createHash('sha256').update(text).digest('hex');

let dir;
let baseCommit;
let context;
// Where Verify edits: the workspace it was given to correct tests in, or the checkout when it got none.
let place;
const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}
function edit(file, text) {
  mkdirSync(path.dirname(path.join(place, file)), { recursive: true });
  writeFileSync(path.join(place, file), text);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'adaptive-verify-'));
  place = dir;
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'ops');
  git('config', 'user.email', 'ops@example.test');
  write('.gitignore', '.codedeck/\n');
  write('src/total.js', 'export const total = list => list.length;\n');
  write('src/label.js', "export const label = 'Total';\n");
  write(TEST, "it('adds', () => { expect(total([1, 2])).toBe(3); });\n");
  git('add', '.');
  git('commit', '-qm', 'start');
  baseCommit = git('rev-parse', 'HEAD');
  // What Develop left: uncommitted work, and a note with a conclusion of its own.
  write('src/total.js', 'export const total = list => list.reduce((sum, one) => sum + one, 0);\n');
  write(`${NOTES}/00-develop.md`, `${CONCLUSION}\n`);
});

afterEach(async () => {
  if (context) {
    for (const run of context.runStore.list()) if (computeActions(run).stop) await context.engine.stop(run.id);
    // A finished run still sweeps its last note into the database.
    await context.started;
    if (context.restored) {
      const {engine,store,db} = context.restored;
      for (const run of store.list()) if (computeActions(run).stop) await engine.stop(run.id);
      db.close();
    }
    await Promise.all(context.reading);
    await delay(20);
    context.db.close();
    context = null;
  }
  rmSync(dir, { recursive: true, force: true });
});

function startVerify({ adaptive = true, holds = [], requirements, verificationLockDir = path.join(dir, '.git', 'verification-lock'), executionReason = () => 'agent_prompt_idle' } = {}) {
  const db = new Database(':memory:');
  const runStore = createRunStore(db, { interruptOnStart: false });
  const place = { repository: 'main', path: dir, repositoryPath: dir, branch: 'main', baseCommit };
  const passes = [];
  const reading = new Set();
  const createWorkflow = ({ notify }) => {
    let snapshot = { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false };
    const end = patch => { snapshot = { ...snapshot, ...patch, active: false }; notify(snapshot); };
    let state = null;
    return {
      readTimeoutsFrom() {}, setAudit() {}, exportState: () => state,
      input: vi.fn(() => { snapshot = { ...snapshot, status: 'running', active: true }; notify(snapshot); }),
      reattach(saved) { state = saved; snapshot = { ...snapshot, status: 'running', active: true }; }, signalIdentifier: () => 'abc', answerText: text => text,
      snapshot: () => snapshot,
      stop() { end({ status: 'stopped' }); },
      start({ requestId, command }, options) {
        snapshot = { ...snapshot, status: 'running', active: true, requestId, iteration: 1 };
        state = { request: { command }, status: 'running', phase: 'waiting', pass: 1,
          identifier: 'abc', passIdentifiers: ['abc'], issuedIdentifiers: ['abc'] };
        passes.push({ command, options, end, input: this.input });
      },
    };
  };
  const buildEngine = (db, runStore) => createRunEngine({
    verificationLockDir, runStore, noteStore:createNoteStore(db), decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db), createWorkflow,
    recoveryHolds: async () => holds,
    readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, readProgressCount: async () => null,
    createWorktree: async () => { throw new Error('the worktree exists'); },
    startSession: async () => `Demo-${passes.length + 1}`,
    attachBackground: () => ({ write() {}, release() {} }),
    classifyReadiness: () => 'ready',
    readExecutionState: async () => ({ executionReason: executionReason(), foregroundCommand: 'node', lines: ['› '],
      profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    readScreen: async () => ['› '],
    readNote(options) {
      const pending = readNote(options).finally(() => reading.delete(pending));
      reading.add(pending);
      return pending;
    },
    writeBrief: async () => `${NOTES}/brief.md`, prepareNotes: async () => {},
    terminalAvailable: () => true, terminalInFolder: async () => true, listWorktreeTerminals: () => [], setTerminalMuted: () => true,
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}),
    listRunPlaces: async () => ({ current: 'main', worktrees: [place], readOnly: [] }),
    fingerprintSources: () => sourceFingerprint([place], execFile),
    readinessPollMs: 5, launchEnterDelayMs: 1,
  });
  const engine = buildEngine(db,runStore);
  const obligations = [{ id: 'O1', source: { path: 'request', digest: sha('request'), line: 1, section: null }, occurrence: 1, text: 'Show the total', phase: null }];
  const node = (name, role, agent, repeat, extra) => ({ kind: 'node', name, role, prompt: `${name} the request`, repeat,
    askOwner: false, readOnly: false, approval: false, agent, ...extra });
  const pending = { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null,
    startedAt: null, finishedAt: null, elapsedMs: 0 };
  const run = runStore.create({
    host: 'local', requestId: 'req-1', workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', project: 'Demo', input: 'Show the total',
    status: 'pending', stopReason: null, currentStepIndex: 1, error: null,
    definition: {
      workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Feature', workflowRevision: 1, agentsDecide: true,
      inputMode: 'descriptive', progressFile: null, notesDir: NOTES, closureCapability: 'delivery-v1',
      steps: [node('Develop', 'Developer', developer, { mode: 'once' }),
        node('Verify', 'Tester', verifier, { mode: 'loop_back', toStepIndex: 0, max: 6 }, { testCapability: 'test-v1' })],
      ...(adaptive && { adaptive: { policy: 'adaptive-v1', intent: 'deliver', obligations,
        obligationsDigest: sha(obligationsFile({ intent: 'deliver', progressFile: null, obligations })),
        profile: { name: 'builders', revision: sha('profile'), limits: LIMITS } } }),
    },
    steps: [{ ...pending, status: 'complete', attempt: 1, sessionId: 'Demo-9' }, pending],
    homePath: dir, worktreePath: dir, worktreeBranch: 'main', baseCommit, worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: sha('snapshot'), body: { version: 1, dependencies: [], decisions: [],
      requirements: requirements ?? [{ id: 'O1', excerpt: 'Show the total', applicability: 'required', critical: false }] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  });
  context = { db, engine, runStore, reading };
  context.started = engine.start(run.id);
  const get = () => runStore.get(run.id);
  return {
    get, passes,
    async restart(changePrompt) {
      await vi.waitFor(() => expect(get().workflowState).not.toBeNull());
      const db = new Database(context.db.serialize());
      // A real backend exit releases process-owned verifier locks.
      await context.engine.stop(run.id);
      await context.started;
      const store = createRunStore(db, {interruptOnStart:false});
      if (changePrompt) {
        const state = store.get(run.id).workflowState;
        state.request.command = changePrompt(state.request.command);
        store.update(run.id, { workflowState: state });
      }
      const engine = buildEngine(db,store);
      context.restored = {db,store,engine};
      return engine.reconcileOnStartup();
    },
    /** The next prompt sent, with the text of the brief it names. */
    async prompt() {
      for (const deadline = Date.now() + 4000; !passes.length; await delay(10)) {
        const { status, error } = get();
        if (Date.now() > deadline || ['error', 'stopped', 'complete'].includes(status)) throw new Error(`No further prompt, the run is ${status}: ${error}`);
      }
      const pass = passes.shift();
      const pinned = pass.command.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
      return { ...pass, stepIndex: get().currentStepIndex, attempt: get().steps[get().currentStepIndex].attempt,
        brief: pass.command + (pinned && existsSync(path.join(dir, pinned)) ? readFileSync(path.join(dir, pinned), 'utf8') : '') };
    },
    events: () => runStore.quality.listEvents(run.id),
    finish: (pass, signal) => pass.end({ status: signal === 'CONTINUE' ? 'stopped' : 'complete', limitReached: signal === 'CONTINUE' }),
  };
}

it('never hands a stopped verifier’s slot to a peer on a failed terminal read', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  let reason = 'agent_prompt_idle';
  const stage = startVerify({ verificationLockDir, executionReason: () => {
    if (reason === 'unreadable') throw new Error('test observation failure');
    return reason;
  } });
  await stage.prompt();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    reason = 'unreadable';
    await context.engine.stop(stage.get().id);
    await context.started;
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining('verification terminal observation failed'), expect.any(Error)));
    reason = 'agent_working';
    await delay(300);
    const during = tryHeavyVerify('local', verificationLockDir);
    during?.();
    expect(during).toBeNull();
  } finally {
    reason = 'agent_prompt_idle';
    logged.mockRestore();
  }
  await vi.waitFor(() => {
    const after = tryHeavyVerify('local', verificationLockDir);
    expect(after).toBeTypeOf('function');
    after();
  }, { timeout: 3000 });
});

it('retains the slot across Stop while the verifier is still working in its terminal', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  let busy = false;
  const stage = startVerify({ verificationLockDir, executionReason: () => busy ? 'agent_working' : 'agent_prompt_idle' });
  await stage.prompt();
  busy = true;
  await context.engine.stop(stage.get().id);
  await context.started;
  const during = tryHeavyVerify('local', verificationLockDir);
  during?.();
  busy = false;
  expect(during).toBeNull();
  await vi.waitFor(() => {
    const after = tryHeavyVerify('local', verificationLockDir);
    expect(after).toBeTypeOf('function');
    after();
  }, { timeout: 3000 });
});

it('queues a heavy verifier before starting its clock or sending a prompt and releases the slot on stop', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const release = tryHeavyVerify('local', verificationLockDir);
  const stage = startVerify({verificationLockDir});
  try {
    await delay(100);
    expect(stage.get().status).toBe('pending');
    expect(stage.passes).toHaveLength(0);
  } finally {
    release();
  }
  const pass = await stage.prompt();
  expect(pass.command).toContain('Postgres');
  expect(tryHeavyVerify('local', verificationLockDir)).toBeNull();
  await context.engine.stop(stage.get().id);
  await context.started;
  tryHeavyVerify('local', verificationLockDir)();
});

it('keeps saved workflows outside the Adaptive verifier queue', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const release = tryHeavyVerify('local', verificationLockDir);
  try {
    const stage = startVerify({ adaptive: false, verificationLockDir });
    expect((await stage.prompt()).command).not.toContain('Postgres');
  } finally {
    release();
  }
});

it('stops a queued heavy verifier without dispatching or releasing another owner’s slot', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const release = tryHeavyVerify('local', verificationLockDir);
  try {
    const stage = startVerify({verificationLockDir});
    await delay(100);
    await context.engine.stop(stage.get().id);
    await context.started;
    expect(stage.get().status).toBe('stopped');
    expect(stage.passes).toHaveLength(0);
    expect(tryHeavyVerify('local', verificationLockDir)).toBeNull();
  } finally {
    release();
  }
});

/** The verifier's question reaches the owner once its three automatic answers are spent. */
async function askOwner(stage, pass) {
  for (let n = 1; n <= 3; n++) {
    pass.end({ status: 'needs_input' });
    await vi.waitFor(() => expect(pass.input).toHaveBeenCalledTimes(n));
  }
  pass.end({ status: 'needs_input' });
  await vi.waitFor(() => expect(stage.get().status).toBe('needs_input'));
}

it.each(['CodeDeck', 'its terminal'])('keeps the heavy verifier slot while a question waits, so an answer in %s cannot overlap a peer, and releases on error', async where => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const stage = startVerify({ verificationLockDir });
  const pass = await stage.prompt();
  await askOwner(stage, pass);
  const during = tryHeavyVerify('local', verificationLockDir);
  during?.();
  expect(during).toBeNull();
  // Typed in the terminal, the answer starts the agent before CodeDeck hears of it.
  if (where === 'CodeDeck') await context.engine.answer(stage.get().id, 'Continue testing');
  else pass.input('Continue testing');
  await vi.waitFor(() => expect(stage.get().status).toBe('running'));
  expect(tryHeavyVerify('local', verificationLockDir)).toBeNull();
  pass.end({ status: 'error', error: 'Verifier failed' });
  await context.started;
  expect(stage.get().status).toBe('error');
  tryHeavyVerify('local', verificationLockDir)();
});

it('takes the slot of a verifier whose question still waits after a restart', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const stage = startVerify({ verificationLockDir });
  await askOwner(stage, await stage.prompt());
  const { reattached } = await stage.restart();
  expect(reattached).toEqual([stage.get().id]);
  const during = tryHeavyVerify('local', verificationLockDir);
  during?.();
  expect(during).toBeNull();
});

it('does not charge a resumed verifier for its wait for the slot, and records the wait', async () => {
  const verificationLockDir = path.join(dir, '.codedeck');
  const stage = startVerify({ verificationLockDir });
  await stage.prompt();
  const { id } = stage.get();
  await context.engine.stop(id);
  await context.started;
  let release = null;
  await vi.waitFor(() => { release = tryHeavyVerify('local', verificationLockDir); expect(release).toBeTypeOf('function'); });
  const spent = () => context.runStore.repairBudget(id, 1, new Date().toISOString()).spentMs;
  const kinds = () => context.runStore.auditPage(id, { page: 0, size: 100, direction: 'asc', stepIndex: 1 }).data.map(row => row.kind);
  const before = spent();
  try {
    await context.engine.resume(id);
    await delay(900);
    expect(stage.passes).toHaveLength(0);
    expect(spent() - before).toBeLessThan(300);
    expect(kinds().slice(-2)).toEqual(['resume', 'verifier_queued']);
  } finally {
    release();
  }
  await stage.prompt();
  expect(spent() - before).toBeLessThan(600);
  expect(kinds().filter(kind => kind.startsWith('verifier_'))).toEqual(['verifier_queued', 'verifier_ready']);
});

const proof = (checkId, more = {}) => ({
  checkId, risk: 'boundary', scenario: 'Add two numbers', assertion: 'The sum is shown', expectedFailure: 'The count is shown',
  observed: 'The sum is shown', outcome: 'pass', procedure: 'node --test src/total.test.js', evidence: 'src/total.js',
  disposition: null, contract: null, baseline: null, repair: null, ...more,
});
const failed = (checkId, more) => proof(checkId, { outcome: 'fail', observed: 'The count is shown', disposition: 'Sent back', ...more });
const repaired = more => proof('spare', { repair: { path: TEST, before: 'Expects the count', after: 'Expects the sum' }, ...more });

/** Writes the notes of one Verify pass and signals twice, as an agent does. Returns the answer to the second signal. */
async function judge(pass, { signal, proofs = [proof('O1')], added = [], lines = [], between = () => {}, beforeSignal = () => {} }) {
  const definition = context.runStore.list()[0].definition;
  const header = pass.brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)[0];
  const risks = (pass.brief.match(/^Required risk categories [^:]*: (.*)$/m)?.[1] ?? '').split(', ').filter(risk => risk && risk !== 'boundary');
  const evidence = [header,
    ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${REASON}`), `NO BOUNDARIES | ${REASON}`,
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${REASON}`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${REASON}`),
    ...[...proofs, ...risks.map(risk => proof(`none-${risk}`, { risk, outcome: 'excluded', disposition: REASON, observed: REASON }))]
      .map(one => `PROOF ${JSON.stringify(one)}`)];
  write(initialReviewPath(definition, 1), `${evidence.join('\n')}\n`);
  const first = await pass.options.confirmSignal(1, signal);
  if (first.stage !== 'test-initial' || first.action !== 'advance') return first;
  place = /^TEST-WORKSPACE main \| (\/.+)$/m.exec(first.correction)?.[1] ?? dir;
  await between(first);
  write(notePath(definition, 1), `${[`RECONCILED ${pass.attempt}`, ...evidence, ...added.map(one => `PROOF ${JSON.stringify(one)}`), ...lines].join('\n')}\n`);
  await beforeSignal();
  return pass.options.confirmSignal(1, signal);
}
const closing = attempt => [`VERDICT ${attempt} PASS`, 'SUITE main | node --test | exit 0'];
const repairLines = (attempt, id, key = 'total.sum') => [
  `REPAIR ${attempt} ${id} | src/total.js | Requirement O1: the count is shown`,
  `PREMISE ${attempt} ${id} ${key}`,
  `PROBES ${attempt} ${id} | state | every caller of total | the list it is given`,
  `CASES ${attempt} ${id} | The sum is shown | two numbers=fail; three numbers=fail; no numbers=pass`,
];

describe('the first judgement of Verify (§8.1)', () => {
  it('gets the original scope without the conclusion of Develop, and hears of it only after its own is recorded', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    expect(pass.brief).toContain('Acceptance criteria: [{"id":"O1","excerpt":"Show the total"}]');
    expect(pass.brief).toContain('Do not read earlier step notes');
    expect(pass.brief).toContain(baseCommit);
    expect(pass.brief).not.toContain(CONCLUSION);
    expect(pass.brief).not.toContain('00-develop.md');

    let recorded;
    const answer = await judge(pass, { signal: 'COMPLETE', lines: closing(1), between(first) {
      recorded = stage.events().filter(event => event.kind === 'initial_test').map(event => event.body.checkId);
      expect(first.correction).toContain('Now read');
    } });
    expect(recorded).toContain('O1');
    expect(answer).toEqual({ ok: true });
    stage.finish(pass, 'COMPLETE');
    await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
    expect(stage.events().findLast(event => event.kind === 'closure').body.status).toBe('verified');
  });

  it('discloses nothing while the first judgement holds no probe of its own', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', proofs: [proof('O1', { outcome: 'skip', disposition: 'Not run' })] });
    expect(answer).toMatchObject({ ok: false, action: 'correct', stage: 'test-initial' });
    expect(answer.correction).not.toContain('Now read');
    expect(stage.events().filter(event => event.kind === 'initial_test')).toEqual([]);
  });
});

describe('the test changes of Verify (§8.2)', () => {
  const weaken = () => edit(TEST, "it.skip('adds', () => { expect(total([1, 2])).toBe(3); });\n");
  const correct = () => edit(TEST, "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });\n");

  it('refuses a correction that switches a test off, whole', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1), between: weaken });
    expect(answer).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
    expect(answer.reason).toContain(TEST);
    expect(stage.events().filter(event => event.kind === 'check')).toEqual([]);
  });

  it('compares with what Develop left uncommitted, not with the last commit', async () => {
    const skipped = "it.skip('later', () => {});\n";
    write(TEST, `${skipped}it('adds', () => { expect(total([1, 2])).toBe(3); });\n`);
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1), between: () => edit(TEST, `${skipped}it('adds', () => { expect(total([1, 2, 3])).toBe(6); });\n`) });
    expect(answer).toMatchObject({ action: 'restart' });
  });

  it.each([
    ['a skip moved between bodies', TEST,
      "it('old', ctx => {\nctx.skip();\n});\nit('adds', ctx => {});",
      "it('old', ctx => {});\nit('adds', ctx => {\nctx.skip();\n});"],
    ['a multiline skip declaration moved between tests', TEST,
      "it.skip(\n'old', () => {});\nit('adds', () => {});",
      "it('old', () => {});\nit.skip(\n'adds', () => {});"],
    ['a stacked annotation moved between methods', 'src/TotalTest.java',
      '@Disabled\n@Test\nvoid old() {}\n@Test\nvoid adds() {}',
      '@Test\nvoid old() {}\n@Disabled\n@Test\nvoid adds() {}'],
  ])('refuses %s', async (_name, file, before, after) => {
    write(file, before);
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, {signal:'COMPLETE',added:[repaired({repair:{path:file,before:'Old check',after:'New check'}})],
      lines:closing(1),between:()=>edit(file,after)});
    expect(answer).toMatchObject({action:'blocked'});
    expect(answer.reason).toContain(file);
  });

  it('refuses a changed gitlink whose directory was never compared', async () => {
    const folder = path.join(dir, 'vendor/lib');
    write('vendor/lib/index.js', 'export const n = 1;');
    execFileSync('git', ['-C',folder,'init','-q']);
    const sub = (...args) => execFileSync('git',['-C',folder,...args],{encoding:'utf8'}).trim();
    sub('add','.'); sub('-c','user.name=Example','-c','user.email=example@example.test','commit','-qm','start');
    const oid = sub('rev-parse','HEAD');
    git('update-index','--add','--cacheinfo','160000,'+oid+',vendor/lib');
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, {signal:'COMPLETE',lines:closing(1),between:()=>write('vendor/lib/index.js','export const n = 2;')});
    expect(answer).toMatchObject({action:'blocked'});
    expect(answer.reason).toContain('vendor/lib');
  });

  it.each(['changed','missing','unchanged'])('reattaches only with an unchanged uncompared pin (%s)', async mode => {
    write('src/token-total.js', 'export {};');
    const stage = startVerify();
    await stage.prompt();
    if (mode === 'changed') write('src/token-total.js', 'export const n = 2;');
    const result = await stage.restart(mode === 'missing' ? command => command.split('\n').filter(line => !line.startsWith('Verify path identities: ')).join('\n') : null);
    expect(result).toEqual(mode === 'unchanged'
      ? {reattached:[stage.get().id],interrupted:[]}
      : {reattached:[],interrupted:[stage.get().id]});
  });

  it('leaves the same correction of a saved workflow as it was', async () => {
    const stage = startVerify({ adaptive: false });
    const pass = await stage.prompt();
    expect(await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1), between: weaken })).toEqual({ ok: true });
  });

  it('judges a corrected test afresh, so that no proof from before it closes the run', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1), between: correct });
    expect(answer).toMatchObject({ ok: false, action: 'restart', stage: 'test-final' });
    pass.end({ status: 'error', error: answer.reason });
    const again = await stage.prompt();
    expect(again).toMatchObject({ stepIndex: 1, attempt: 2 });
    expect(await judge(again, { signal: 'COMPLETE', lines: closing(2) })).toEqual({ ok: true });
    stage.finish(again, 'COMPLETE');
    await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
  });

  it.each([
    ['a product file changed beside a corrected test', () => { correct(); edit('src/label.js', "export const label = 'Sum';\n"); }],
    ['a manifest changed beside a corrected test', () => { correct(); edit('package.json', '{}\n'); }],
    ['a recorded result changed beside a corrected test', () => { correct(); edit('src/__snapshots__/total.test.js.snap', 'x\n'); }],
    ['a test deleted', () => rmSync(path.join(place, TEST))],
    ['a product file changed by itself', () => edit('src/label.js', "export const label = 'Sum';\n")],
  ])('keeps refusing %s', async (_name, between) => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1), between });
    expect(answer).toMatchObject({ ok: false, action: 'blocked', reason: 'Test must limit changes to documented test repairs' });
  });

  it.each([
    ['a product file replaced by a link', () => { rmSync(path.join(place, 'src/label.js')); symlinkSync('total.js', path.join(place, 'src/label.js')); }, 'src/label.js'],
    ['a new link', () => symlinkSync('total.js', path.join(place, 'src/other.test.js')), 'src/other.test.js'],
    ['a product file whose name keeps its content out of the record', () => edit('src/token-total.js', 'export {};\n'), 'src/token-total.js'],
  ])('refuses %s', async (_name, between, file) => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', lines: closing(1), between });
    expect(answer).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
    expect(answer.reason).toContain(file);
  });
});

describe('the workspace Verify corrects tests in (§8.2)', () => {
  const NEXT = "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });\n";
  const FILES = ['src/label.js', 'src/total.js', TEST];
  const read = () => FILES.map(file => readFileSync(path.join(dir, file), 'utf8'));
  const correction = { signal: 'COMPLETE', added: [repaired()], lines: closing(1) };

  it.each(['mixed', 'product alone', 'clean'])('leaves the checkout byte for byte after %s', async mode => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = read();
    const status = git('status', '--porcelain');
    const answer = await judge(pass, { ...correction, added: mode === 'mixed' ? [repaired()] : [], between() {
      if (mode === 'mixed') edit(TEST, NEXT);
      if (mode !== 'clean') edit('src/label.js', "export const label = 'Sum';\n");
    } });
    expect(answer).toMatchObject(mode === 'clean' ? { ok: true } : { ok: false, action: 'blocked' });
    expect(read()).toEqual(before);
    expect(git('status', '--porcelain')).toBe(status);
  });

  it('starts from what Develop left uncommitted, and is named to an adaptive Verify only', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    expect(pass.brief).not.toContain('TEST-WORKSPACE');
    await judge(pass, { ...correction, added: [], between(first) {
      expect(first.correction.match(/^TEST-WORKSPACE .*$/gm)).toEqual([`TEST-WORKSPACE main | ${place}`]);
      expect(place).not.toBe(dir);
      expect(FILES.map(file => readFileSync(path.join(place, file), 'utf8'))).toEqual(read());
    } });
  });

  it('names no workspace to a saved workflow', async () => {
    const pass = await startVerify({ adaptive: false }).prompt();
    await judge(pass, { ...correction, added: [], between: first => expect(first.correction).not.toContain('TEST-WORKSPACE') });
  });

  it('takes a correction over on the real signal only, not when the note is previewed', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const old = read();
    const answer = await judge(pass, { ...correction, between: () => edit(TEST, NEXT), async beforeSignal() {
      const preview = await prepareTest({ run: stage.get(), stepIndex: 1, attempt: 1, store: context.runStore.quality,
        buildManifest: createLocalManifest({ qualityStore: context.runStore.quality,
          listRunPlaces: async () => ({ worktrees: [{ repository: 'main', path: dir, baseCommit }] }) }),
        readPlan: async () => ({ status: 'absent', required: false, phases: [] }),
        readStepNote: async run => readNote({ worktreePath: dir, definition: run.definition, stepIndex: 1 }) });
      expect(await preview.confirm(1, 'COMPLETE', { dryRun: true })).toMatchObject({ action: 'restart' });
      expect(read()).toEqual(old);
    } });
    expect(answer).toMatchObject({ action: 'restart' });
    expect(read()).toEqual([old[0], old[1], NEXT]);
  });

  it.each(['src/label.js', TEST])('keeps what another writer changed in the checkout meanwhile (%s) and takes nothing over', async file => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const [label, total, test] = read();
    const other = file === TEST ? "it('adds', () => { expect(total([4])).toBe(4); });\n" : "export const label = 'Other';\n";
    const answer = await judge(pass, { ...correction, between() { edit(TEST, NEXT); write(file, other); } });
    expect(answer).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
    expect(answer.reason).toContain(file);
    expect(read()).toEqual(file === TEST ? [label, total, other] : [other, total, test]);
  });

  it('takes a correction over beside a fault of the product, before its results are recorded', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'CONTINUE', proofs: [failed('O1')], added: [repaired()], lines: repairLines(1, 'O1'), between: () => edit(TEST, NEXT) });
    expect(answer).toEqual({ ok: true });
    expect(read()[2]).toBe(NEXT);
    const current = await createLocalManifest({ qualityStore: context.runStore.quality,
      listRunPlaces: async () => ({ worktrees: [{ repository: 'main', path: dir, baseCommit }] }) })(stage.get());
    const checks = stage.events().filter(event => event.kind === 'check');
    expect(checks.length).toBeGreaterThan(0);
    expect(new Set(checks.map(event => event.body.candidateDigest))).toEqual(new Set([current.manifestDigest]));
  });

  it('accepts a new test that its own proof cites, and leaves output of the runner behind', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const file = 'src/label.test.js';
    const answer = await judge(pass, { ...correction, added: [repaired({ evidence: file, repair: { path: file, before: 'No check', after: 'Expects the label' } })], between() {
      edit(file, "it('labels', () => { expect(label).toBe('Total'); });\n");
      edit('test-results/run.json', '{}');
      edit('npm-debug.log', 'x');
    } });
    expect(answer).toMatchObject({ action: 'restart' });
    expect(readFileSync(path.join(dir, file), 'utf8')).toContain('labels');
    expect([existsSync(path.join(dir, 'test-results')), existsSync(path.join(dir, 'npm-debug.log'))]).toEqual([false, false]);
  });

  it('refuses a changed file mode, whole', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const old = read();
    const answer = await judge(pass, { ...correction, between() { edit(TEST, NEXT); chmodSync(path.join(place, TEST), 0o755); } });
    expect(answer).toMatchObject({ action: 'blocked' });
    expect(answer.reason).toContain(TEST);
    expect(read()).toEqual(old);
  });
});

describe('paths the candidate holds no digest of (§8.2)', () => {
  const link = target => { rmSync(path.join(place, 'src/label.js'), { force: true }); symlinkSync(target, path.join(place, 'src/label.js')); };
  it.each([
    ['a link that Develop left', () => link('total.js'), () => link('total.test.js'), 'src/label.js'],
    ['a file Develop left whose name may hold a secret', () => edit('src/token-total.js', 'export {};\n'), () => edit('src/token-total.js', 'export default 1;\n'), 'src/token-total.js'],
  ])('refuses a further change of %s, and accepts it unchanged', async (_name, develop, change, file) => {
    develop();
    const stage = startVerify();
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'COMPLETE', lines: closing(1), between: change });
    expect(answer).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
    expect(answer.reason).toContain(file);
    develop();
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toEqual({ ok: true });
  });
});

describe('the routing of what Verify reports (§8.3)', () => {
  const maintenance = kind => attempt => [`REPAIR ${attempt} gap | ${TEST} | The mock differs`, `IMPACT ${attempt} gap ${kind}`];
  async function report(stage, lines, proofs) {
    const pass = await stage.prompt();
    const answer = await judge(pass, { signal: 'CONTINUE', proofs, lines: lines(pass.attempt) });
    if (answer.ok) stage.finish(pass, 'CONTINUE');
    return answer;
  }

  it.each([['test', true, 1], ['evidence', true, 1], ['test', false, 0]])('sends a fault of the %s (adaptive=%s) to step %i', async (kind, adaptive, step) => {
    const stage = startVerify({ adaptive });
    expect(await report(stage, maintenance(kind), [proof('O1'), failed('gap')])).toEqual({ ok: true });
    expect(await stage.prompt()).toMatchObject({ stepIndex: step });
  });

  it('sends a reproduced fault of the product to Develop', async () => {
    const stage = startVerify();
    expect(await report(stage, attempt => repairLines(attempt, 'O1'), [failed('O1')])).toEqual({ ok: true });
    const next = await stage.prompt();
    expect(next.stepIndex).toBe(0);
    expect(next.brief).toContain('REPAIR_RECOVERY');
  });

  it.each([[true], [false]])('asks for the reproduction of a product fault nobody showed (adaptive=%s)', async adaptive => {
    const stage = startVerify({ adaptive });
    const answer = await report(stage, attempt => repairLines(attempt, 'guess'), [proof('O1')]);
    if (!adaptive) expect(answer).toEqual({ ok: true });
    else {
      expect(answer).toMatchObject({ ok: false, action: 'correct', stage: 'test-final' });
      expect(answer.reason).toContain('guess');
      expect(stage.get().currentStepIndex).toBe(1);
    }
  });

  it('keeps the risk a check first failed under', async () => {
    const stage = startVerify();
    expect(await report(stage, maintenance('test'), [proof('O1'), failed('gap')])).toEqual({ ok: true });
    const again = await stage.prompt();
    const answer = await judge(again, { signal: 'COMPLETE', added: [proof('gap', { risk: 'recovery' })], lines: closing(2) });
    expect(answer).toMatchObject({ ok: false, action: 'correct', stage: 'test-final' });
    expect(answer.reason).toContain('gap requires boundary but received recovery');
  });

  it('stops a run that goes on repairing its own tests', async () => {
    const stage = startVerify();
    await report(stage, maintenance('test'), [proof('O1'), failed('gap')]);
    await report(stage, attempt => [`REPAIR ${attempt} other | ${TEST} | Another mock differs`, `IMPACT ${attempt} other test`], [proof('O1'), failed('other')]);
    await vi.waitFor(() => expect(stage.get()).toMatchObject({ status: 'stopped', stopReason: 'no_progress' }));
  });
});

describe('the acceptance of an adaptive run (§8.4)', () => {
  it.each([[true], [false]])('does not accept while a question to the owner is open (adaptive=%s)', async adaptive => {
    const stage = startVerify({ adaptive, holds: [{ questionId: 'Q1' }] });
    const pass = await stage.prompt();
    expect(await judge(pass, { signal: 'COMPLETE', lines: closing(1) })).toEqual({ ok: true });
    stage.finish(pass, 'COMPLETE');
    if (!adaptive) {
      await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
      return;
    }
    expect((await stage.prompt()).stepIndex).toBe(0);
    expect(stage.events().findLast(event => event.kind === 'closure').body)
      .toMatchObject({ status: 'blocked', route: 'repair', reasons: [expect.stringContaining('owner')] });
  });

  it.each([[true], [false]])('does not accept without proof of every original obligation (adaptive=%s)', async adaptive => {
    const stage = startVerify({ adaptive, requirements: [{ id: 'O2', excerpt: 'Another', applicability: 'required', critical: false }] });
    const pass = await stage.prompt();
    expect(await judge(pass, { signal: 'COMPLETE', proofs: [proof('O2')], lines: closing(1) })).toEqual({ ok: true });
    stage.finish(pass, 'COMPLETE');
    if (!adaptive) {
      await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
      return;
    }
    expect((await stage.prompt()).stepIndex).toBe(1);
    expect(stage.events().findLast(event => event.kind === 'closure').body)
      .toMatchObject({ status: 'blocked', route: 'test', reasons: [expect.stringContaining('O1')] });
  });

  it('does not accept a verdict on files that changed after it', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    expect(await judge(pass, { signal: 'COMPLETE', lines: closing(1) })).toEqual({ ok: true });
    write('src/total.js', 'export const total = () => 0;\n');
    stage.finish(pass, 'COMPLETE');
    expect((await stage.prompt()).stepIndex).toBe(1);
    expect(stage.events().findLast(event => event.kind === 'closure').body.status).toBe('blocked');
  });
});
