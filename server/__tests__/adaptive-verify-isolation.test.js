/**
 * Verify of an adaptive delivery edits and runs tests in a workspace of its own (§8.2). Real: the engine,
 * its stores, Git, the files and the handoff validator. Scripted: the terminal and what Verify writes.
 * The checkout may change only by an accepted correction, on the real signal.
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const TEST = 'src/total.test.js';
const LIB_TEST = 'src/format.test.js';
const OLD = "it('adds', () => { expect(total([1, 2])).toBe(3); });\n";
const NEXT = "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });\n";
const sha = text => createHash('sha256').update(text).digest('hex');

let dir;
let others;
let commits;
let context;
const gitIn = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(file, text, root = dir) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}
function repository(prefix, files) {
  // The handoff channel refuses a worktree behind a link, as the temporary folder is on macOS.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  gitIn(root, 'init', '-q', '-b', 'main');
  gitIn(root, 'config', 'user.name', 'ops');
  gitIn(root, 'config', 'user.email', 'ops@example.test');
  for (const [file, text] of Object.entries(files)) write(file, text, root);
  gitIn(root, 'add', '.');
  gitIn(root, 'commit', '-qm', 'start');
  return root;
}

/** Every byte, mode and link of a checkout, and what Git says of it. */
function snapshot(root) {
  const entries = [];
  const walk = folder => {
    for (const name of readdirSync(path.join(root, folder)).sort()) {
      if (!folder && (name === '.git' || name === '.codedeck')) continue;
      const file = path.join(folder, name);
      const stat = lstatSync(path.join(root, file));
      if (stat.isDirectory()) walk(file);
      else entries.push([file, stat.mode, stat.isSymbolicLink()
        ? 'link ' + readlinkSync(path.join(root, file)) : readFileSync(path.join(root, file), 'base64')]);
    }
  };
  walk('');
  return { entries, status: gitIn(root, 'status', '--porcelain', '--untracked-files=all') };
}

beforeEach(() => {
  dir = repository('verify-isolation-', {
    '.gitignore': '.codedeck/\n',
    'src/total.js': 'export const total = list => list.length;\n',
    'src/label.js': "export const label = 'Total';\n",
    [TEST]: OLD,
  });
  others = [];
  commits = new Map([[dir, gitIn(dir, 'rev-parse', 'HEAD')]]);
  // What Develop left uncommitted: a changed file and a new one.
  write('src/total.js', 'export const total = list => list.reduce((sum, one) => sum + one, 0);\n');
  write('src/sum.js', 'export const sum = 1;\n');
  write(`${NOTES}/00-develop.md`, 'Done.\n');
});

afterEach(async () => {
  if (context) {
    for (const run of context.runStore.list()) if (computeActions(run).stop) await context.engine.stop(run.id);
    await context.started;
    if (context.restored) {
      const { engine, store, db } = context.restored;
      for (const run of store.list()) if (computeActions(run).stop) await engine.stop(run.id);
      db.close();
    }
    await Promise.all(context.reading);
    await delay(40);
    context.db.close();
    context = null;
  }
  for (const root of [dir, ...others]) rmSync(root, { recursive: true, force: true });
});

function secondRepository() {
  const root = repository('verify-isolation-lib-', {
    'src/format.js': 'export const format = n => String(n);\n',
    [LIB_TEST]: "it('formats', () => { expect(format(1)).toBe('1'); });\n",
  });
  others.push(root);
  commits.set(root, gitIn(root, 'rev-parse', 'HEAD'));
  return root;
}

function startVerify({ adaptive = true, lib = null, runner = null, combined = false } = {}) {
  const db = new Database(':memory:');
  const runStore = createRunStore(db, { interruptOnStart: false });
  const places = [['main', dir], ...(lib ? [['lib', lib]] : [])].map(([name, root]) => ({
    repository: name, path: root, repositoryPath: root, branch: 'main', baseCommit: commits.get(root),
  }));
  const passes = [];
  const reattached = [];
  const reading = new Set();
  const createWorkflow = ({ notify }) => {
    let snapshotState = { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false };
    const end = patch => { snapshotState = { ...snapshotState, ...patch, active: false }; notify(snapshotState); };
    let state = null;
    return {
      readTimeoutsFrom() {}, setAudit() {}, input() {}, exportState: () => state,
      reattach(saved, options) {
        state = saved;
        snapshotState = { ...snapshotState, status: 'running', active: true, iteration: 1 };
        reattached.push(options);
      },
      signalIdentifier: () => 'abc', answerText: text => text,
      snapshot: () => snapshotState,
      stop() { end({ status: 'stopped' }); },
      start({ requestId, command }, options) {
        snapshotState = { ...snapshotState, status: 'running', active: true, requestId, iteration: 1 };
        state = { request: { command }, status: 'running', phase: 'waiting', pass: 1,
          identifier: 'abc', passIdentifiers: ['abc'], issuedIdentifiers: ['abc'] };
        passes.push({ command, options, end });
      },
    };
  };
  const buildEngine = (db, runStore) => createRunEngine({
    verificationLockDir: path.join(dir, '.codedeck', 'verify-lock'),
    runStore, noteStore: createNoteStore(db), decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db), createWorkflow,
    recoveryHolds: async () => [],
    resolveHostTools: () => ({ fs, execFile: promisify(execFile), runner, pathExists: async () => true }),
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
    listRunPlaces: async () => ({ current: 'main', worktrees: places, readOnly: [] }),
    fingerprintSources: () => sourceFingerprint(places, execFile),
    readinessPollMs: 5, launchEnterDelayMs: 1, dialogPollMs: 20,
  });
  const engine = buildEngine(db, runStore);
  const obligations = [{ id: 'O1', source: { path: 'request', digest: sha('request'), line: 1, section: null }, occurrence: 1, text: 'Show the total', phase: null }];
  const node = (name, role, agent, repeat, extra) => ({ kind: 'node', name, role, prompt: `${name} the request`, repeat,
    askOwner: false, readOnly: false, approval: false, agent, ...extra });
  const pending = { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null,
    startedAt: null, finishedAt: null, elapsedMs: 0 };
  const run = runStore.create({
    host: runner ? 'worker' : 'local', requestId: 'req-1', workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', project: 'Demo', input: 'Show the total',
    status: 'pending', stopReason: null, currentStepIndex: 1, error: null,
    definition: {
      workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Feature', workflowRevision: 1, agentsDecide: true,
      inputMode: 'descriptive', progressFile: null, notesDir: NOTES, closureCapability: 'delivery-v1',
      steps: [node('Develop', 'Developer', developer, { mode: 'once' }),
        node('Verify', 'Tester', verifier, { mode: 'loop_back', toStepIndex: 0, max: 6 },
          { testCapability: 'test-v1', ...(combined && { reviewCapability: 'combined' }) })],
      ...(adaptive && { adaptive: { policy: 'adaptive-v1', intent: 'deliver', obligations,
        obligationsDigest: sha(obligationsFile({ intent: 'deliver', progressFile: null, obligations })),
        profile: { name: 'builders', revision: sha('profile'), limits: LIMITS } } }),
    },
    steps: [{ ...pending, status: 'complete', attempt: 1, sessionId: 'Demo-9' }, pending],
    homePath: dir, worktreePath: dir, worktreeBranch: 'main', baseCommit: commits.get(dir), worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: sha('snapshot'), body: { version: 1, dependencies: [], decisions: [],
      requirements: [{ id: 'O1', excerpt: 'Show the total', applicability: 'required', critical: false }] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  });
  context = { db, engine, runStore, reading };
  context.started = engine.start(run.id);
  const get = () => runStore.get(run.id);
  return {
    get, repositories: places.map(place => place.repository),
    async restart() {
      await vi.waitFor(() => expect(get().workflowState).not.toBeNull());
      const db = new Database(context.db.serialize());
      // Preserve the running snapshot, then let the old controller release its
      // process lock before the replacement reattaches to the same workspace.
      await context.engine.stop(run.id);
      await context.started;
      const store = createRunStore(db, { interruptOnStart: false });
      const engine = buildEngine(db, store);
      context.restored = { db, store, engine };
      expect(await engine.reconcileOnStartup()).toEqual({ reattached: [run.id], interrupted: [] });
      return reattached.at(-1);
    },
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
    finish: (pass, signal) => pass.end({ status: signal === 'CONTINUE' ? 'stopped' : 'complete', limitReached: signal === 'CONTINUE' }),
  };
}

const proof = (checkId, more = {}) => ({
  checkId, risk: 'boundary', scenario: 'Add two numbers', assertion: 'The sum is shown', expectedFailure: 'The count is shown',
  observed: 'The sum is shown', outcome: 'pass', procedure: 'node --test src/total.test.js', evidence: 'src/total.js',
  disposition: null, contract: null, baseline: null, repair: null, ...more,
});
const repaired = (checkId = 'spare', file = TEST) => proof(checkId, { repair: { path: file, before: 'Expects the count', after: 'Expects the sum' } });
const closing = (stage, attempt) => [`VERDICT ${attempt} PASS`, ...stage.repositories.map(name => `SUITE ${name} | node --test | exit 0`)];

const textOf = (pass, answer) => [pass.brief, answer?.correction, answer?.report].filter(Boolean).join('\n');
/** The workspace the reconcile instructions name for a repository. Never the checkout. */
function workspace(pass, answer, repositoryName = 'main') {
  const found = new RegExp(`^TEST-WORKSPACE ${repositoryName} \\| (/.+)$`, 'm').exec(textOf(pass, answer))?.[1];
  expect(found, `TEST-WORKSPACE line for ${repositoryName}`).toBeDefined();
  expect(found).not.toBe(dir);
  expect(others).not.toContain(found);
  return found;
}

/** The independent judgement of one Verify pass. Answers what the engine says to it. */
async function independent(pass) {
  const definition = context.runStore.list()[0].definition;
  const header = pass.brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)[0];
  const risks = (pass.brief.match(/^Required risk categories [^:]*: (.*)$/m)?.[1] ?? '').split(', ').filter(risk => risk && risk !== 'boundary');
  pass.evidence = [header,
    ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${REASON}`), `NO BOUNDARIES | ${REASON}`,
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${REASON}`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${REASON}`),
    ...[proof('O1'), ...risks.map(risk => proof(`none-${risk}`, { risk, outcome: 'excluded', disposition: REASON, observed: REASON }))]
      .map(one => `PROOF ${JSON.stringify(one)}`)];
  write(initialReviewPath(definition, 1), `${pass.evidence.join('\n')}\n`);
  const first = await pass.options.confirmSignal(1, 'COMPLETE');
  expect(first).toMatchObject({ action: 'advance', stage: 'test-initial' });
  return first;
}
function reconciledNote(pass, { added = [], lines }) {
  const definition = context.runStore.list()[0].definition;
  write(notePath(definition, 1), `${[`RECONCILED ${pass.attempt}`, ...pass.evidence,
    ...added.map(one => `PROOF ${JSON.stringify(one)}`), ...lines].join('\n')}\n`);
}
const preview = async () => {
  const answer = await promisify(execFile)(process.execPath, [path.join(dir, NOTES, 'validate-handoff.mjs'), 'COMPLETE'], { cwd: dir })
    .catch(error => error);
  return answer.stdout;
};

const inPlace = (place, file, text) => write(file, text, place);
const correct = place => inPlace(place, TEST, NEXT);

it('routes the adaptive manifest, isolation and accepted test correction to the selected SSH host', async () => {
  const operations = [];
  const runner = { kind: 'ssh', host: 'worker', run: async (cmd, args, options) => {
    expect(cmd).toBe('node');
    operations.push(JSON.parse(options.input).operation);
    return { stdout:execFileSync(process.execPath, args, { ...options, encoding:'utf8', stdio:'pipe' }) };
  } };
  const stage = startVerify({runner, combined:true});
  const pass = await stage.prompt();
  expect(operations).toContain('manifest');
  expect(pass.brief).toContain('TRACE <kind> | <file:line or probe>');
  expect(pass.brief.match(/default EXECUTED <below>;<at>;<above>/g)).toHaveLength(1);
  expect(pass.brief).toContain('bypass EXECUTED <below>;<at>;<above>');
  correct(workspace(pass, await independent(pass)));
  expect(operations).toContain('open');
  expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(OLD);
  reconciledNote(pass, { added: [repaired()], lines: closing(stage, pass.attempt) });
  expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ action:'restart', stage:'test-final' });
  expect(operations).toEqual(expect.arrayContaining(['read','promote']));
  expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(NEXT);
}, 20000);

it('returns the exact boundary row format without reflecting text from a rejected row', async () => {
  const stage = startVerify();
  const pass = await stage.prompt();
  const header = pass.brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)[0];
  const definition = context.runStore.list()[0].definition;
  write(initialReviewPath(definition, 1), [header,
    ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${REASON}`),
    'BOUNDARY untrusted-limit | probe | default EXECUTED a;b;c',
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${REASON}`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${REASON}`),
    'PROOF ' + JSON.stringify(proof('O1')), ''].join('\n'));
  const answer = await preview();
  expect(answer).toContain('incomplete BOUNDARY row');
  expect(answer).toContain('default EXECUTED <below>;<at>;<above>');
  expect(answer).toContain('bypass EXECUTED <below>;<at>;<above>');
  expect(answer).not.toContain('untrusted-limit');
});

describe('a refused edit leaves the checkout as it was', () => {
  it.each([
    ['a product file beside a corrected test', place => { correct(place); inPlace(place, 'src/label.js', "export const label = 'Sum';\n"); }, true],
    ['a product file by itself', place => inPlace(place, 'src/label.js', "export const label = 'Sum';\n"), false],
    ['a deleted test', place => rmSync(path.join(place, TEST)), true],
    ['a renamed test', place => renameSync(path.join(place, TEST), path.join(place, 'src/renamed.test.js')), true],
    ['a manifest beside a corrected test', place => { correct(place); inPlace(place, 'package.json', '{}\n'); }, true],
    ['a link beside a corrected test', place => { correct(place); symlinkSync('total.js', path.join(place, 'src/other.test.js')); }, true],
    ['a test that was switched off', place => inPlace(place, TEST, OLD.replace('it(', 'it.skip(')), true],
  ])('%s', async (_name, edit, documented) => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    edit(workspace(pass, await independent(pass)));
    reconciledNote(pass, { added: documented ? [repaired()] : [], lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
    expect(snapshot(dir)).toEqual(before);
  });

  it('keeps what another writer changed in the checkout and promotes nothing', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    correct(workspace(pass, await independent(pass)));
    write('src/label.js', "export const label = 'Owner';\n");
    const before = snapshot(dir);
    reconciledNote(pass, { added: [repaired()], lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('ignored dependencies of the checkout', () => {
  const MODULE = 'node_modules/local-fixture/index.js';
  const MODULE_TEST = 'node_modules/local-fixture/index.test.js';
  const PINNED = 'module.exports = 10;\n';
  const editModule = place => inPlace(place, MODULE, 'module.exports = 11;\n');
  const editLabel = place => inPlace(place, 'src/label.js', "export const label = 'Sum';\n");
  function install(root = dir) {
    write('.git/info/exclude', 'node_modules/\n', root);
    write(MODULE, PINNED, root);
    write(MODULE_TEST, OLD, root);
  }

  it.each([
    ['dependency edit alone', editModule, false],
    ['dependency plus product edit', place => { editModule(place); editLabel(place); }, false],
    ['dependency edit beside a corrected test', place => { editModule(place); correct(place); }, true],
    ['dependency test with a documented correction', place => inPlace(place, MODULE_TEST, NEXT), true, MODULE_TEST],
    ['deleted dependency file', place => rmSync(path.join(place, MODULE)), false],
  ])('refuses each signal after a %s and keeps the bytes of the checkout', async (_name, edit, documented, corrected = TEST) => {
    install();
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    expect(before.entries.map(([file]) => file)).toContain(MODULE);
    const place = workspace(pass, await independent(pass));
    expect(readFileSync(path.join(place, MODULE), 'utf8')).toBe(PINNED);
    edit(place);
    expect(snapshot(dir)).toEqual(before);
    reconciledNote(pass, { added: documented ? [repaired('spare', corrected)] : [], lines: closing(stage, pass.attempt) });
    for (let signal = 0; signal < 2; signal += 1) {
      const answer = await pass.options.confirmSignal(1, 'COMPLETE');
      expect(answer).toMatchObject({ ok: false, action: 'blocked', stage: 'test-final' });
      expect(answer.reason).toMatch(/Test changed installed dependencies: .*node_modules\/local-fixture\/index\./);
      expect(snapshot(dir)).toEqual(before);
    }
  });

  it('accepts an unchanged dependency that was read', async () => {
    install();
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    const place = workspace(pass, await independent(pass));
    expect(execFileSync(process.execPath, ['-p', "require('local-fixture')"], { cwd: place, encoding: 'utf8' })).toBe('10\n');
    reconciledNote(pass, { lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: true });
    expect(snapshot(dir)).toEqual(before);
  });

  it('still refuses the edit after a restart of the server', async () => {
    install();
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    const place = workspace(pass, await independent(pass));
    editModule(place);
    const options = await stage.restart();
    expect(snapshot(dir)).toEqual(before);
    expect(readFileSync(path.join(place, MODULE), 'utf8')).toBe('module.exports = 11;\n');
    reconciledNote(pass, { lines: closing(stage, pass.attempt) });
    expect(await options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked',
      reason: expect.stringContaining('installed dependencies') });
    expect(snapshot(dir)).toEqual(before);
  }, 20000);

  it('protects the dependencies of a second repository', async () => {
    const lib = secondRepository();
    install(lib);
    const stage = startVerify({ lib });
    const pass = await stage.prompt();
    const before = [snapshot(dir), snapshot(lib)];
    editModule(workspace(pass, await independent(pass), 'lib'));
    expect([snapshot(dir), snapshot(lib)]).toEqual(before);
    reconciledNote(pass, { lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
    expect([snapshot(dir), snapshot(lib)]).toEqual(before);
  });
});

describe('an accepted correction', () => {
  it('needs no edit at all: a clean pass is accepted and changes nothing', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    workspace(pass, await independent(pass));
    reconciledNote(pass, { lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: true });
    expect(snapshot(dir)).toEqual(before);
  });

  it('reaches the checkout on the real signal only, and is verified again in a clean workspace', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const before = snapshot(dir);
    const first = workspace(pass, await independent(pass));
    correct(first);
    reconciledNote(pass, { added: [repaired()], lines: closing(stage, pass.attempt) });
    expect(await preview()).toContain('Test corrected an unlocked test');
    expect(snapshot(dir)).toEqual(before);

    const answer = await pass.options.confirmSignal(1, 'COMPLETE');
    expect(answer).toMatchObject({ ok: false, action: 'restart', stage: 'test-final' });
    expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(NEXT);
    expect(snapshot(dir).entries.filter(([file]) => file !== TEST)).toEqual(before.entries.filter(([file]) => file !== TEST));

    pass.end({ status: 'error', error: answer.reason });
    const again = await stage.prompt();
    expect(again).toMatchObject({ stepIndex: 1, attempt: 2 });
    const header = brief => brief.match(/^TEST-PROOF \d+ ([a-f0-9]{64})$/m)[1];
    expect(header(again.brief)).not.toBe(header(pass.brief));
    const second = workspace(again, await independent(again));
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(readFileSync(path.join(second, TEST), 'utf8')).toBe(NEXT);
    reconciledNote(again, { lines: closing(stage, again.attempt) });
    expect(await again.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: true });
    stage.finish(again, 'COMPLETE');
    await vi.waitFor(() => expect(stage.get().status).toBe('complete'));
  }, 20000);

  it('keeps the edits of the workspace over a restart of the server', async () => {
    const stage = startVerify();
    const pass = await stage.prompt();
    const place = workspace(pass, await independent(pass));
    correct(place);
    const before = snapshot(dir);
    const options = await stage.restart();
    expect(readFileSync(path.join(place, TEST), 'utf8')).toBe(NEXT);
    expect(snapshot(dir)).toEqual(before);
    reconciledNote(pass, { added: [repaired()], lines: closing(stage, pass.attempt) });
    expect(await options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'restart' });
    expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(NEXT);
  }, 20000);
});

describe('two repositories', () => {
  const libNext = "it('formats', () => { expect(format(2)).toBe('2'); });\n";
  async function correctBoth() {
    const lib = secondRepository();
    const stage = startVerify({ lib });
    const pass = await stage.prompt();
    const first = await independent(pass);
    correct(workspace(pass, first, 'main'));
    inPlace(workspace(pass, first, 'lib'), LIB_TEST, libNext);
    reconciledNote(pass, { added: [repaired(), repaired('spare-lib', LIB_TEST)], lines: closing(stage, pass.attempt) });
    return { lib, pass, stage };
  }

  it('promotes both corrections together', async () => {
    const { lib, pass } = await correctBoth();
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'restart' });
    expect(readFileSync(path.join(dir, TEST), 'utf8')).toBe(NEXT);
    expect(readFileSync(path.join(lib, LIB_TEST), 'utf8')).toBe(libNext);
  });

  it('promotes neither when the second one was changed by another writer', async () => {
    const { lib, pass } = await correctBoth();
    write('src/format.js', 'export const format = n => `${n}`;\n', lib);
    const before = [snapshot(dir), snapshot(lib)];
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
    expect([snapshot(dir), snapshot(lib)]).toEqual(before);
  });
});

describe('a saved workflow', () => {
  it('gets no workspace and works in the checkout as before', async () => {
    const stage = startVerify({ adaptive: false });
    const pass = await stage.prompt();
    const answer = await independent(pass);
    expect(textOf(pass, answer)).not.toContain('TEST-WORKSPACE');
    correct(dir);
    reconciledNote(pass, { added: [repaired()], lines: closing(stage, pass.attempt) });
    expect(await pass.options.confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: true });
  });
});
