/**
 * Both journals of one adaptive run through the real program (Phase 4, Spec §12 A07–A08): what the
 * crew recorded about a proven cause, the stopped peer and the shared check, what the server keeps of
 * the same run, and a Verify verdict which a late merge overtakes.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { createCrewSettings } from '../crew-settings.js';
import { decideClosure } from '../pipelines/closure-decision.js';
import { createObjectiveCollector } from '../pipelines/objective-collector.js';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createQualityLinks } from '../pipelines/quality-links.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createLocalManifest } from '../pipelines/review-protocol.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRunStore } from '../pipelines/run-store.js';
import { prepareTest } from '../pipelines/test-protocol.js';

const program = fileURLToPath(new URL('../../crew/bin/codedeck-crew.mjs', import.meta.url));
const standIn = fileURLToPath(new URL('../../crew/test-support/stand-in-agent.mjs', import.meta.url));
const sha = text => createHash('sha256').update(text).digest('hex');
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const iteration = 'ab123456-1';
const NOTES = '.codedeck/runs/ab123456';
const SNAP = 'd'.repeat(64);
const launch = 'codedeck-crew run --profile standard';
let fixture;

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const jsonLines = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

const pending = () => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null,
  startedAt: null, finishedAt: null, elapsedMs: 0 });
const step = (name, role, launchCommand, repeat, extra = {}) => ({ kind: 'node', name, role, prompt: 'Do the ' + name, repeat, askOwner: false,
  readOnly: false, approval: false, agent: { id: randomUUID(), name: 'Agent', launchCommand, resetCommand: '/clear' }, ...extra });

function stage() {
  const root = mkdtempSync('/tmp/reuse-server-');
  const home = path.join(root, 'home');
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'work');
  const socket = path.join(root, 'tmux');
  const log = path.join(root, 'agent.jsonl');
  const env = {
    PATH: [path.join(root, 'bin'), process.env.PATH].join(path.delimiter), HOME: home,
    LANG: 'en_US.UTF-8', TERM: 'xterm-256color', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    STANDIN_LOG: log, STANDIN_MODE: 'investigate', STANDIN_REPORTER: 'report', STANDIN_RUN_WORKTREE: worktree, STANDIN_FOCUSED: '1',
    // A member's turn runs in a tmux pane, which a stop kills outright: the stand-in is told not to
    // wait for the stopped one to say what it was refused.
    STANDIN_STOP_DELAY: '1',
  };
  const ws = fixture = { root, home, worktree, socket, log };
  const git = (...args) => execFileSync('git', args, { cwd: main, env, encoding: 'utf8', timeout: 5000 }).trim();
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { env, encoding: 'utf8', timeout: 5000, stdio: 'pipe' });

  mkdirSync(main);
  git('init', '-q');
  git('config', 'user.name', 'ops');
  git('config', 'user.email', 'ops@example.test');
  write(path.join(main, '.gitignore'), '.codedeck/\nbrief.md\n');
  // The contrast probe fails on purpose, so the piece checks run another file.
  write(path.join(main, 'package.json'), JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }));
  write(path.join(main, 'normal.test.cjs'), "require('node:test')('normal piece check', () => {});\n");
  write(path.join(main, 'investigation.test.cjs'), `const { test } = require('node:test');
const assert = require('node:assert/strict');
test('stale export hides rows', () => assert.equal(0, 1));
test('fresh export includes rows', () => assert.equal(1, 1));
`);
  write(path.join(main, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] } }));
  write(path.join(main, 'app.test.js'), 'test total\n');
  git('add', '.');
  git('commit', '-qm', 'start');
  const baseCommit = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '--detach', worktree);

  write(path.join(home, '.codedeck-crew/profiles.json'), JSON.stringify({
    version: 1, enabled: true, profiles: {
      standard: {
        staffing: 'self', members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
        reporter: 'builder', skipPermissions: true,
        limits: { active: 2, total: 2, minutes: 60, turnMinutes: 45, turnsPerPiece: 8, tokens: null },
      },
    },
  }));
  const agent = path.join(root, 'bin/claude');
  write(agent, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(standIn)} "$@"\n`);
  chmodSync(agent, 0o755);

  const obligations = ['Edit checkout', 'Edit delivery'].map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: sha('request'), line: index + 1, section: null },
  }));
  const contents = obligationsFile({ intent: 'deliver', progressFile: null, obligations });
  write(path.join(worktree, NOTES, 'obligations.json'), contents);
  const body = `Work on this request.\nOBLIGATIONS ${NOTES}/obligations.json sha256=${sha(contents)}\nIteration identifier: ${iteration}\n`;

  const workflowId = randomUUID();
  const run = {
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'Demo', host: 'local', input: 'edit checkout and delivery',
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId, workflowName: 'Adaptive', workflowRevision: 1, agentsDecide: true, progressFile: null, notesDir: NOTES, closureCapability: 'delivery-v1',
      steps: [step('Develop', 'Developer', launch, { mode: 'once' }),
        step('Verify', 'Tester', 'solo-agent', { mode: 'loop_back', toStepIndex: 0, max: 3 }, { testCapability: 'test-v1', reviewCapability: 'combined' })],
      adaptive: {
        policy: 'adaptive-v1', intent: 'deliver', obligations, obligationsDigest: sha(contents),
        profile: { name: 'standard', revision: sha('profile'), limits: { active: 2, total: 2, minutes: 60, turnMinutes: 45, turnsPerPiece: 8, tokens: null } },
      },
    },
    steps: [pending(), pending()], homePath: main, worktreePath: worktree, worktreeBranch: 'feature/x', baseCommit,
    worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: SNAP, body: { version: 1, requirements: ['R1', 'R2'].map(id => ({ id, excerpt: 'Shows the total', applicability: 'required', critical: false })), dependencies: [], decisions: [] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  };

  const crew = createCrewSettings({ program, env });
  const warnings = [];
  /** The server: its database, its stores and the collector which reads the crew's activity. */
  const boot = () => {
    const db = new Database(path.join(root, 'server.sqlite'));
    const runStore = createRunStore(db, { interruptOnStart: false });
    const readRunClock = createRunClock(db);
    const collector = createObjectiveCollector({ runStore, readRunClock, memberActivity: query => crew.activity(query),
      isContainerAgent: command => command === launch, now: () => new Date().toISOString(), warn: warning => warnings.push(warning) });
    const projection = createObjectiveProjection({ runStore, readRunClock, requestStore: createRequestStore(db),
      links: createQualityLinks({ db, runs: runStore, onChange: () => {} }) });
    Object.assign(ws, { db, runStore, collector, projection });
  };
  boot();
  const created = ws.runStore.create(run);
  const query = { workflowRunId: created.id, afterSeq: 0, size: 100 };
  const capture = () => tmux('capture-pane', '-p', '-S', '-200', '-t', 'host:0.0').trim();
  const turnErrors = () => globSync('.codedeck-crew/runs/*/members/*/*-turn-*.log', { cwd: home })
    .flatMap(file => readFileSync(path.join(home, file), 'utf8').split('\n').filter(line => /Error:|fatal:|Refused/.test(line)).slice(-3)).join('\n');
  const start = async () => {
    const command = ['exec', quote(process.execPath), quote(program), 'run', '--profile', 'standard', '--auto-checks',
      '--policy', 'adaptive-v1', '--intent', 'deliver'].join(' ');
    tmux('new-session', '-d', '-s', 'host', '-c', worktree, '-x', '160', '-y', '70', command);
    await vi.waitFor(() => expect(capture()).toContain('crew>'), { timeout: 5000 });
  };

  return Object.assign(ws, {
    run: created, baseCommit, warnings, tmux, start,
    starts: () => jsonLines(log),
    async deliver() {
      await start();
      execFileSync('tmux', ['-S', socket, 'load-buffer', '-b', 'brief', '-'], { env, input: `CodeDeck workflow attempt: run-${created.id}-0-1\n${body}`, timeout: 5000 });
      tmux('paste-buffer', '-p', '-d', '-b', 'brief', '-t', 'host:0.0');
      tmux('send-keys', '-t', 'host:0.0', 'Enter');
      // A killed stand-in records no signal, and without that record its next turn would hang as well.
      const stops = `${log}.stops`;
      const marking = setInterval(() => {
        if (!existsSync(stops) || !readFileSync(stops, 'utf8').includes('started')) return;
        appendFileSync(stops, 'signal received\n');
        clearInterval(marking);
      }, 20);
      ws.marking = marking;
      const screen = await vi.waitFor(() => {
        const output = capture();
        expect(output, turnErrors()).toMatch(new RegExp(`\\[\\[CDW:${iteration}:(COMPLETE|CONTINUE|NEEDS_INPUT)\\]\\]`));
        return output;
      }, { timeout: 40_000, interval: 200 });
      expect(screen, turnErrors()).toContain(`[[CDW:${iteration}:COMPLETE]]`);
    },
    reuse: async () => (await crew.reuse(query)).data,
    activity: async () => (await crew.activity(query)).data,
    async collect() {
      await ws.collector.sync(created.id);
      expect(warnings).toEqual([]);
      return ws.projection.records(created.id).filter(record => record.source === 'member');
    },
    /** Both programs end and start again over what they left on disk. */
    async restart() {
      const pid = Number(tmux('display-message', '-p', '-t', 'host:0.0', '#{pane_pid}').trim());
      process.kill(pid, 'SIGKILL');
      await vi.waitFor(() => expect(() => capture()).toThrow(), { timeout: 5000 });
      ws.collector.stop();
      ws.db.close();
      boot();
      await start();
    },
  });
}

function killFixtureProcess(ws, pid) {
  const identity = spawnSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1000 });
  if (identity.status !== 0 || !identity.stdout.split(/\s+/).includes(`STANDIN_LOG=${ws.log}`)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

afterEach(async () => {
  if (!fixture) return;
  try {
    const running = fixture.socket && existsSync(fixture.socket);
    const starts = fixture.starts?.() ?? [];
    if (running) {
      try { fixture.tmux('kill-server'); } catch { /* The isolated server may have exited with its last pane. */ }
    }
    for (const { pid } of starts) killFixtureProcess(fixture, pid);
    clearInterval(fixture.marking);
    fixture.collector?.stop();
    fixture.db?.close();
    if (running && starts.length) {
      // The terminal hands Git cleanup to a detached process when the pane closes.
      await vi.waitFor(() => {
        const logs = globSync('.codedeck-crew/runs/*/clean.log', { cwd: fixture.home });
        expect(logs.some(file => readFileSync(path.join(fixture.home, file), 'utf8').trim().length > 0)).toBe(true);
      }, { timeout: 5000 });
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fixture = undefined;
  }
});

const of = (rows, kind) => rows.filter(row => row.kind === kind);
const proofOf = checkId => ({ checkId, risk: 'recovery', scenario: 'Recovery probe', assertion: 'Rejects invalid input', expectedFailure: 'Missing validation',
  observed: 'Refused', outcome: 'pass', procedure: 'Run the probe', evidence: 'app.test.js', disposition: null, contract: null, baseline: null, repair: null });

/** Verify's first attempt on the run's worktree, up to the point where its final note is written. */
async function verifying(ws) {
  const { run, worktree, baseCommit } = ws;
  const store = ws.runStore.quality;
  const buildManifest = createLocalManifest({ qualityStore: store, listRunPlaces: async () => ({ worktrees: [{ repository: 'app', path: worktree, baseCommit }] }) });
  const manifest = await buildManifest(run);
  store.appendEvent({ runId: run.id, snapshotId: store.latestSnapshot(run.id).id, kind: 'scope', actor: 'server', dedupeKey: 'scope:' + randomUUID(), body: {
    version: 1, stepIndex: 1, stepName: 'Verify', attempt: 1, capability: 'combined', scope: 'whole_change', reason: 'unphased', completionBlocked: false,
    phase: null, openPhases: 0, candidateDigest: manifest.manifestDigest, context: 'fresh', independent: true,
    inputs: manifest.repositories.map(repo => ({ repository: repo.repository, baseCommit: repo.baseCommit, files: repo.inputFiles.map(file => [file.path, file.digest]) })) } });
  let finalNote = null;
  const test = await prepareTest({ run, stepIndex: 1, attempt: 1, store, buildManifest, readPlan: async () => ({ status: 'absent', required: false, phases: [] }),
    readStepNote: async () => ({ status: 'present', content: finalNote }) });
  const coverage = ['NO TRACE state | pure', 'NO TRACE handoff | none', 'NO TRACE recovery | none', 'NO BOUNDARIES | none', 'NO RETRY local | none',
    'NO RETRY service | none', 'NO RETRY resume | none', 'NO SUPPORT withdrawn | none', 'NO SUPPORT superseded | none', 'NO SUPPORT invalidated | none'];
  const lines = proofs => proofs.map(proof => 'PROOF ' + JSON.stringify(proof));
  write(path.join(worktree, NOTES, '01-verify.initial.md'), [test.header, ...coverage, ...lines([proofOf('probe')])].join('\n'));
  expect(await test.capture(1)).toMatchObject({ recorded: true });
  finalNote = [test.header, 'RECONCILED 1', ...lines(['probe', 'R1', 'R2'].map(proofOf)), 'VERDICT 1 PASS'].join('\n');
  return { test, digest: manifest.manifestDigest };
}

it('proves a cause once, stops the redundant peer, shares one check and refuses a verdict a late merge overtook', async () => {
  const ws = stage();
  await ws.deliver();
  const rows = await ws.reuse();

  // Identical requests: every check ran once, and the second request was answered by that run.
  const runs = of(rows, 'check_run');
  expect(runs.length).toBeGreaterThanOrEqual(2);
  expect(new Set(runs.map(row => row.body.key)).size).toBe(runs.length);
  expect(of(rows, 'check_result').map(row => row.subject).sort()).toEqual(runs.map(row => row.subject).sort());
  const uses = of(rows, 'check_use').filter(row => row.body.how !== 'stale');
  expect(uses.length).toBeGreaterThanOrEqual(1);
  for (const use of uses) expect(runs.map(row => row.subject)).toContain(use.subject);

  // One cause of T1 is confirmed, the other is redundant, and the symptom of T2 is left alone.
  const hypotheses = of(rows, 'hypothesis');
  const about = unit => hypotheses.filter(row => row.body.hypothesis.symptoms.some(symptom => symptom.split('.')[0] === unit)).map(row => row.subject);
  expect(about('T1')).toHaveLength(2);
  expect(about('T2')).toHaveLength(1);
  const states = Object.fromEntries(of(rows, 'hypothesis_state').map(row => [row.subject, row.body.state]));
  expect(about('T1').map(id => states[id]).sort()).toEqual(['confirmed', 'redundant']);
  expect(states[about('T2')[0]]).not.toBe('redundant');
  expect(of(rows, 'piece_cancelled').map(row => row.body.hypothesisId)).not.toContain(about('T2')[0]);

  // The stop and its confirmation.
  expect(readFileSync(`${ws.log}.stops`, 'utf8')).toContain('started');
  const requests = of(rows, 'stop_requested');
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(states[request.body.hypothesisId]).toBe('redundant');
  expect(states[request.body.by]).toBe('confirmed');
  expect(of(rows, 'stop_confirmed')).toMatchObject([{ subject: request.subject, actor: 'service', body: { via: 'turn_ended' } }]);
  expect(of(rows, 'stop_unconfirmed')).toEqual([]);

  // The stopped turn is in the server's journal once.
  const { memberId, turn } = request.body;
  const stopped = row => row.memberId === memberId && row.turn === turn;
  const activity = await ws.activity();
  expect(activity.filter(row => stopped(row) && row.phase === 'closed')).toHaveLength(1);
  const receipts = await ws.collect();
  expect(receipts.filter(stopped).map(row => row.phase).sort()).toEqual(['closed', 'opened']);
  expect(await ws.collect()).toEqual(receipts);

  await ws.restart();
  expect(await ws.reuse()).toEqual(rows);
  expect(await ws.activity()).toEqual(activity);
  expect(await ws.collect()).toEqual(receipts);

  // A merge lands after Verify judged the candidate.
  const { test, digest } = await verifying(ws);
  write(path.join(ws.worktree, 'late.txt'), 'merged after the verdict\n');
  expect(await test.confirm(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
  const store = ws.runStore.quality;
  const late = store.objectives.reuse(ws.run.id).map(record => record.body).filter(body => body.previousCandidateDigest === digest);
  expect(late).toHaveLength(1);
  expect(late[0].candidateDigest).not.toBe(digest);
  expect(Object.fromEntries(late[0].entries.map(({ checkId, decision, reasons }) => [checkId, [decision, ...reasons]])))
    .toEqual({ probe: ['invalidated', 'source'], R1: ['invalidated', 'source'], R2: ['invalidated', 'source'] });
  const events = store.listEvents(ws.run.id);
  for (const candidateDigest of [digest, late[0].candidateDigest]) {
    expect(decideClosure({ snapshot: store.latestSnapshot(ws.run.id), events, candidateDigest, reviewIndex: null, testIndex: 1,
      tasksComplete: true, baseCommits: [ws.baseCommit] }).status).toBe('blocked');
  }
  expect(ws.runStore.get(ws.run.id).status).not.toBe('complete');
}, 90_000);
