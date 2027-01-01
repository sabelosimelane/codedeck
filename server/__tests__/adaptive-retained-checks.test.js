/**
 * A correction by Verify keeps every active check of the test file it changes (Spec §8.2), as the real run
 * engine applies it. Real: the engine, its stores, Git and the files of the worktree. Scripted: the terminal
 * and what Verify writes. The rule on its own is in adaptive-verification.test.js.
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { sourceFingerprint } from '../pipelines/repair-evidence.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { computeActions } from '../pipelines/run-machine.js';
import { initialReviewPath, notePath, readNote } from '../pipelines/run-notes.js';
import { createRunStore } from '../pipelines/run-store.js';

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
const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'adaptive-verify-'));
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
    await Promise.all(context.reading);
    await delay(20);
    context.db.close();
    context = null;
  }
  rmSync(dir, { recursive: true, force: true });
});

function startVerify() {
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
      readTimeoutsFrom() {}, setAudit() {}, input() {}, exportState: () => state,
      reattach(saved) { state = saved; snapshot = { ...snapshot, status: 'running', active: true }; }, signalIdentifier: () => 'abc', answerText: text => text,
      snapshot: () => snapshot,
      stop() { end({ status: 'stopped' }); },
      start({ requestId, command }, options) {
        snapshot = { ...snapshot, status: 'running', active: true, requestId, iteration: 1 };
        state = { request: { command }, status: 'running', phase: 'waiting', pass: 1,
          identifier: 'abc', passIdentifiers: ['abc'], issuedIdentifiers: ['abc'] };
        passes.push({ command, options, end });
      },
    };
  };
  const buildEngine = (db, runStore) => createRunEngine({
    verificationLockDir: path.join(dir, '.git', 'verification-lock'),
    runStore, noteStore:createNoteStore(db), decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db), createWorkflow,
    recoveryHolds: async () => [],
    readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, readProgressCount: async () => null,
    createWorktree: async () => { throw new Error('the worktree exists'); },
    startSession: async () => `Demo-${passes.length + 1}`,
    attachBackground: () => ({ write() {}, release() {} }),
    classifyReadiness: () => 'ready',
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '],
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
      adaptive: { policy: 'adaptive-v1', intent: 'deliver', obligations,
        obligationsDigest: sha(obligationsFile({ intent: 'deliver', progressFile: null, obligations })),
        profile: { name: 'builders', revision: sha('profile'), limits: LIMITS } },
    },
    steps: [{ ...pending, status: 'complete', attempt: 1, sessionId: 'Demo-9' }, pending],
    homePath: dir, worktreePath: dir, worktreeBranch: 'main', baseCommit, worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: sha('snapshot'), body: { version: 1, dependencies: [], decisions: [],
      requirements: [{ id: 'O1', excerpt: 'Show the total', applicability: 'required', critical: false }] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  });
  context = { db, engine, runStore, reading };
  context.started = engine.start(run.id);
  const get = () => runStore.get(run.id);
  return {
    get, passes,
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

const proof = (checkId, more = {}) => ({
  checkId, risk: 'boundary', scenario: 'Add two numbers', assertion: 'The sum is shown', expectedFailure: 'The count is shown',
  observed: 'The sum is shown', outcome: 'pass', procedure: 'node --test src/total.test.js', evidence: 'src/total.js',
  disposition: null, contract: null, baseline: null, repair: null, ...more,
});
const repaired = more => proof('spare', { repair: { path: TEST, before: 'Expects the count', after: 'Expects the sum' }, ...more });

/** Writes the notes of one Verify pass and signals twice, as an agent does. Returns the answer to the second signal. */
async function judge(pass, { signal, proofs = [proof('O1')], added = [], lines = [], between = () => {} }) {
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
  await between(first);
  write(notePath(definition, 1), `${[`RECONCILED ${pass.attempt}`, ...evidence, ...added.map(one => `PROOF ${JSON.stringify(one)}`), ...lines].join('\n')}\n`);
  return pass.options.confirmSignal(1, signal);
}
const closing = attempt => [`VERDICT ${attempt} PASS`, 'SUITE main | node --test | exit 0'];
/** Where Verify edits: the workspace it was given, or the worktree itself when it has none. */
function editPlace(pass, first) {
  const text = [pass.brief, first?.correction, first?.report].filter(Boolean).join('\n');
  return /^TEST-WORKSPACE main \| (\/.+)$/m.exec(text)?.[1] ?? dir;
}
const ONE = "it('adds', () => { expect(total([1, 2])).toBe(3); });\n";
const SECOND = 'expect(total([1, 2, 3])).toBe(7);';
const two = (second, name = 'it') => `${name}('adds', () => { expect(total([1, 2])).toBe(3); ${second} });\n`;

// The first assertion always survives. What happens to the second one decides.
it.each([
  ['skip option', ONE, "it('adds', { skip: true }, () => { expect(total([1, 2])).toBe(3); });\n", 'blocked'],
  ['t.skip call', ONE, "it('adds', t => { t.skip(); expect(total([1, 2])).toBe(3); });\n", 'blocked'],
  ['unrelated replacement', ONE, "it('unrelated', () => { expect(true).toBe(true); });\n", 'blocked'],
  ['it.skip of one assertion', ONE, "it.skip('adds', () => { expect(total([1, 2])).toBe(3); });\n", 'blocked'],
  ['corrected sum', ONE, "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });\n", 'restart'],
  ['remove failing second expectation', two(SECOND), two(''), 'blocked'],
  ['guard second with if false', two(SECOND), two(`if (false) { ${SECOND} }`), 'blocked'],
  ['second in uncalled function', two(SECOND), two(`function later() { ${SECOND} }`), 'blocked'],
  ['second in uncalled arrow', two(SECOND), two(`const later = () => { ${SECOND} };`), 'blocked'],
  ['second swallowed by a passing catch', two(SECOND), two(`try { ${SECOND} } catch (e) { expect(e).toBeDefined(); }`), 'blocked'],
  ['second swallowed by an unrelated catch assertion', two(SECOND), two(`try { ${SECOND} } catch { expect(true).toBe(true); }`), 'blocked'],
  ['second inside a function checked for presence', two(SECOND), two(`expect(() => { ${SECOND} }).toBeDefined();`), 'blocked'],
  ['second inside a function checked for type', two(SECOND), two(`expect(function () { ${SECOND} }).toBeInstanceOf(Function);`), 'blocked'],
  ['second after a return', two(SECOND), two(`return; ${SECOND}`), 'blocked'],
  ['it.skip of two assertions', two(SECOND), two(SECOND, 'it.skip'), 'blocked'],
  ['correct 7 to 6 retaining both assertions', two(SECOND), two(SECOND.replace('7', '6')), 'restart'],
])('judges the correction %s', async (_name, before, text, action) => {
  write(TEST, before);
  const stage = startVerify();
  const pass = await stage.prompt();
  const answer = await judge(pass, { signal: 'COMPLETE', added: [repaired()], lines: closing(1),
    between: first => writeFileSync(path.join(editPlace(pass, first), TEST), text) });
  expect(answer).toMatchObject({ ok: false, action });
  expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(action === 'restart' ? text : before);
  if (action !== 'restart') return;
  pass.end({ status: 'error', error: answer.reason });
  const again = await stage.prompt();
  expect(again).toMatchObject({ stepIndex: 1, attempt: 2 });
  expect(await judge(again, { signal: 'COMPLETE', lines: closing(2) })).toEqual({ ok: true });
  stage.finish(again, 'COMPLETE');
  await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
});
