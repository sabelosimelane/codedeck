import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createCrewSettings } from '../crew-settings.js';
import { createObjectiveCollector } from '../pipelines/objective-collector.js';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createQualityLinks } from '../pipelines/quality-links.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRunStore } from '../pipelines/run-store.js';
import { startRun } from './helpers/objective-journey.js';

const program = fileURLToPath(new URL('../../crew/bin/codedeck-crew.mjs', import.meta.url));
const standIn = fileURLToPath(new URL('../../crew/test-support/stand-in-agent.mjs', import.meta.url));
const minute = 60_000;
const timeout = 30_000;
const hash = text => createHash('sha256').update(text).digest('hex');
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const launch = 'codedeck-crew run --profile standard';
const iteration = 'ab123456-1';
const ready = 'crew>';
let fixture;

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function jsonLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function stage({ texts = ['Edit checkout', 'Edit delivery'], mode = 'staffing', adaptive = true, policy = 'adaptive-v1', setup = null } = {}) {
  const root = mkdtempSync('/tmp/staff-server-');
  const home = path.join(root, 'home');
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'work');
  const socket = path.join(root, 'tmux');
  const log = path.join(root, 'agent.jsonl');
  const prepared = path.join(root, 'prepared');
  const env = {
    PATH: [path.join(root, 'bin'), process.env.PATH].join(path.delimiter), HOME: home,
    LANG: 'en_US.UTF-8', TERM: 'xterm-256color', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    STANDIN_LOG: log, STANDIN_MODE: mode, STANDIN_REPORTER: 'report', STANDIN_RUN_WORKTREE: worktree,
    STANDIN_FOCUSED: '1',
  };
  const git = (...args) => execFileSync('git', args, { cwd: main, env, encoding: 'utf8', timeout: 5000 });
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { env, encoding: 'utf8', timeout: 5000 });
  const db = new Database(path.join(root, 'server.sqlite'));
  const crew = createCrewSettings({ program, env });
  const service = fixture = { db, crew, root, home, worktree, log, socket, tmux };

  mkdirSync(main);
  git('init', '-q');
  git('config', 'user.name', 'Staffing Test');
  git('config', 'user.email', 'fixture@example.test');
  write(path.join(main, 'docs/todo.md'), `## Phase 1: Checkout\n- [${adaptive ? 'x' : ' '}] Edit checkout\n`);
  write(path.join(main, '.gitignore'), '.codedeck/\nbrief.md\n');
  write(path.join(main, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  write(path.join(main, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] } }));
  if (setup) {
    // Automatic discovery installs from a lockfile. Stub only that fixture install.
    write(path.join(main, 'package-lock.json'), '{}\n');
    const npm = execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
    const install = path.join(root, 'bin/npm');
    write(install, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] !== 'ci') {
  const result = require('node:child_process').spawnSync(${JSON.stringify(npm)}, process.argv.slice(2), { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (path.basename(process.cwd()) === 'm2') {
  const file = ${JSON.stringify(prepared)};
  const first = !fs.existsSync(file);
  fs.appendFileSync(file, JSON.stringify(process.pid) + '\\n');
  if (${JSON.stringify(setup)} === 'fail') process.exitCode = 12;
  else if (first) setTimeout(() => {}, 20_000);
}
`);
    chmodSync(install, 0o755);
  }
  git('add', '.');
  git('commit', '-qm', 'Staffing test input');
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

  const file = '.codedeck/runs/ab123456/obligations.json';
  const obligations = texts.map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: null,
    source: { path: 'request', digest: hash(texts.join('\n')), line: index + 1, section: null },
  }));
  const contents = JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations }) + '\n';
  write(path.join(worktree, file), contents);
  const request = adaptive ? `Work on this request.\nOBLIGATIONS ${file} sha256=${hash(contents)}` : 'Read docs/todo.md and build its next phase.';
  const body = `${request}\nIteration identifier: ${iteration}\n`;
  write(path.join(worktree, 'brief.md'), body);
  const runStore = createRunStore(db, { interruptOnStart: false });
  const runId = startRun({ runStore });
  const readRunClock = createRunClock(db);
  const warnings = [];
  const collector = createObjectiveCollector({ runStore, readRunClock, memberActivity: query => crew.activity(query),
    isContainerAgent: command => command === 'group-runner --profile p', now: () => new Date().toISOString(),
    warn: warning => warnings.push(warning) });
  const projection = createObjectiveProjection({ runStore, readRunClock,
    requestStore: createRequestStore(db), links: createQualityLinks({ db, runs: runStore, onChange: () => {} }) });
  const query = { workflowRunId: runId, afterSeq: 0, size: 100 };
  const flags = ['--profile', 'standard', ...(adaptive ? ['--auto-checks', '--policy', policy, '--intent', 'deliver'] : [])];
  const capture = () => tmux('capture-pane', '-p', '-S', '-200', '-t', 'host:0.0').trim();
  const turnErrors = () => globSync('.codedeck-crew/runs/*/members/*/*-turn-*.log', { cwd: home })
    .flatMap(file => readFileSync(path.join(home, file), 'utf8').split('\n')
      .filter(line => /Error:|fatal:|Refused/.test(line)).slice(-3)).join('\n');

  return Object.assign(service, {
    query, capture, projection, runId, collector, warnings,
    starts: () => jsonLines(log), setupAttempts: () => jsonLines(prepared),
    read: name => readFileSync(path.join(worktree, name), 'utf8'),
    activity: () => crew.activity(query),
    staffing: () => crew.staffing(query),
    async start({ linked = true } = {}) {
      const command = ['exec', quote(process.execPath), quote(program), 'run', ...flags].join(' ');
      tmux('new-session', '-d', '-s', 'host', '-c', worktree, '-x', '160', '-y', '70', command);
      await vi.waitFor(() => expect(capture()).toContain(ready), { timeout: 5000 });
      const brief = linked ? `CodeDeck workflow attempt: run-${runId}-0-1\n${body}` : body;
      execFileSync('tmux', ['-S', socket, 'load-buffer', '-b', 'brief', '-'], { env, input: brief, timeout: 5000 });
      tmux('paste-buffer', '-p', '-d', '-b', 'brief', '-t', 'host:0.0');
      tmux('send-keys', '-t', 'host:0.0', 'Enter');
    },
    async complete() {
      const screen = await vi.waitFor(() => {
        const output = capture();
        expect(output).toMatch(new RegExp(`\\[\\[CDW:${iteration}:(COMPLETE|CONTINUE|NEEDS_INPUT)\\]\\]`));
        return output;
      }, { timeout: 12_000 });
      expect(screen, turnErrors()).toContain(`[[CDW:${iteration}:COMPLETE]]`);
    },
    crash() {
      const pid = Number(tmux('display-message', '-p', '-t', 'host:0.0', '#{pane_pid}').trim());
      process.kill(pid, 'SIGKILL');
    },
    standalone() {
      return execFileSync(process.execPath, [program, 'run', '--brief', 'brief.md', ...flags],
        { cwd: worktree, env, encoding: 'utf8', timeout: 12_000 });
    },
    oldActivity() {
      // Older linked turns have the original opening event without a later closing event.
      // Replay that wire shape over the adapter seam with openings from the real program.
      const old = createCrewSettings({ program, env, execFile: (file, args, options, done) =>
        execFile(file, args, options, (error, stdout, stderr) => {
          if (error) return done(error, stdout, stderr);
          const page = JSON.parse(stdout);
          const data = page.data.filter(row => row.phase === 'opened');
          done(null, JSON.stringify({ ...page, data, throughSeq: data.at(-1)?.seq ?? query.afterSeq }), stderr);
        }) });
      return old.activity(query);
    },
    async collect() {
      await collector.sync(runId);
      expect(warnings).toEqual([]);
      return projection.records(runId).filter(record => record.source === 'member');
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
    const running = existsSync(fixture.socket);
    const starts = fixture.starts?.() ?? [];
    if (running) {
      try { fixture.tmux('kill-server'); } catch { /* The isolated server may have exited with its last pane. */ }
    }
    for (const { pid } of starts) killFixtureProcess(fixture, pid);
    for (const pid of fixture.setupAttempts?.() ?? []) killFixtureProcess(fixture, pid);
    fixture.collector?.stop();
    fixture.db.close();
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

const closedTurns = page => page.data.filter(row => row.phase === 'closed');
const memberIds = stage => [...new Set(stage.starts().map(turn => turn.member).filter(id => id !== 'reporter'))].sort();
const duration = row => Date.parse(row.endedAt) - Date.parse(row.startedAt);

function bothFiles(stage) {
  expect(stage.read('src/T1/P1.txt')).toBe('P1\n');
  expect(stage.read('src/T2/P2.txt')).toBe('P2\n');
}

it('admits useful work, reads overlapping live turns and accounts for both merged changes once', async () => {
  const ws = stage();
  await ws.start();
  await ws.complete();
  const { data: staffing } = await ws.staffing();
  expect(staffing).toHaveLength(2);
  const [decision, outcome] = staffing;
  expect(decision).toMatchObject({ phase: 'decided', action: 'recruit', code: 'gain', memberId: 'm2',
    withoutMs: 14 * minute, withMs: 9 * minute, gainMs: 5 * minute, addedAgentMs: 3 * minute });
  expect(outcome).toMatchObject({ phase: 'observed', result: 'merged', decisionId: decision.decisionId, boardId: decision.boardId });

  const turns = closedTurns(await ws.activity());
  const builders = turns.filter(row => row.memberId !== 'reporter');
  expect(builders.map(row => row.memberId).sort()).toEqual(['m1', 'm2']);
  const overlap = Math.min(...builders.map(row => Date.parse(row.endedAt))) - Math.max(...builders.map(row => Date.parse(row.startedAt)));
  expect(overlap).toBeGreaterThan(0);
  expect(Math.min(...turns.filter(row => row.memberId === 'reporter').map(row => Date.parse(row.startedAt))))
    .toBeGreaterThanOrEqual(Math.max(...builders.map(row => Date.parse(row.endedAt))));
  bothFiles(ws);

  const receipts = await ws.collect();
  expect(receipts).toHaveLength(turns.length * 2);
  const agentMs = turns.reduce((sum, row) => sum + duration(row), 0);
  expect(ws.projection.view(ws.runId)).toMatchObject({ agentMs, activeMs: agentMs - overlap });
  expect(await ws.collect()).toEqual(receipts);
}, timeout);

it('reads automatic staffing decisions and the measured outcome through the workflow adapter', async () => {
  const ws = stage({ mode: 'staffing-revise', policy: 'adaptive-v2' });
  await ws.start();
  await ws.complete();
  const { data } = await ws.staffing();
  expect(data).toMatchObject([
    { phase: 'decided', requester: 'service', pieceId: 'P2', action: 'keep', code: 'no_basis' },
    { phase: 'decided', requester: 'service', pieceId: 'P2', action: 'recruit', memberId: 'm2', gainMs: 300000 },
    { phase: 'observed', requester: 'service', result: 'merged', memberId: 'm2' },
  ]);
  expect(data[2].decisionId).toBe(data[1].decisionId);
  expect(data[2].elapsedMs).toBeGreaterThan(0);
  expect(memberIds(ws)).toEqual(['m1', 'm2']);
  bothFiles(ws);
}, timeout);

it('keeps the small case solo without a staffing decision', async () => {
  const ws = stage({ texts: ['Edit checkout'] });
  await ws.start();
  await ws.complete();
  expect((await ws.staffing()).data).toEqual([]);
  expect(memberIds(ws)).toEqual(['m1']);
  expect(closedTurns(await ws.activity()).filter(row => row.memberId === 'm1')).toHaveLength(1);
  expect(ws.read('src/T1/P1.txt')).toBe('P1\n');
}, timeout);

it('keeps an equal projection with one decision and no extra member turn', async () => {
  const ws = stage({ mode: 'staffing-no-gain' });
  await ws.start();
  await ws.complete();
  const { data } = await ws.staffing();
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({ phase: 'decided', action: 'keep', code: 'no_gain', memberId: null, gainMs: 0 });
  expect(data[0].withoutMs).toBe(data[0].withMs);
  expect(memberIds(ws)).toEqual(['m1']);
  expect(closedTurns(await ws.activity()).filter(row => row.memberId === 'm1')).toHaveLength(1);
  bothFiles(ws);
}, timeout);

it('records one failed preparation and reassigns its work without starting the peer', async () => {
  const ws = stage({ setup: 'fail' });
  await ws.start();
  await ws.complete();
  const { data } = await ws.staffing();
  expect(data).toHaveLength(2);
  expect(data[0]).toMatchObject({ phase: 'decided', action: 'recruit', memberId: 'm2' });
  expect(data[1]).toMatchObject({ phase: 'observed', result: 'start_failed', decisionId: data[0].decisionId });
  expect(ws.setupAttempts()).toHaveLength(1);
  expect(memberIds(ws)).toEqual(['m1']);
  bothFiles(ws);
}, timeout);

it('resumes a reserved peer after a kill without duplicating a decision, receipt or start', async () => {
  const ws = stage({ setup: 'block' });
  await ws.start();
  await vi.waitFor(() => expect(ws.setupAttempts()).toHaveLength(1), { timeout: 8000 });
  const original = (await ws.staffing()).data;
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ phase: 'decided', action: 'recruit', memberId: 'm2' });
  const before = await ws.collect();
  expect(before.some(row => row.phase === 'opened' && row.memberId === 'm1')).toBe(true);
  ws.crash();
  killFixtureProcess(ws, ws.setupAttempts()[0]);
  for (const turn of ws.starts()) killFixtureProcess(ws, turn.pid);
  await vi.waitFor(() => expect(() => ws.capture()).toThrow(), { timeout: 5000 });
  await ws.start();
  await ws.complete();
  const { data } = await ws.staffing();
  expect(data).toHaveLength(2);
  expect(data[0]).toEqual(original[0]);
  expect(data[1]).toMatchObject({ phase: 'observed', result: 'merged', decisionId: original[0].decisionId });
  expect(ws.setupAttempts()).toHaveLength(2);
  expect(ws.starts().filter(turn => turn.member === 'm2')).toHaveLength(1);
  bothFiles(ws);
  const receipts = await ws.collect();
  expect(receipts).toEqual(expect.arrayContaining(before));
  const keys = receipts.map(row => `${row.sourceId}:${row.phase}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(await ws.collect()).toEqual(receipts);
}, 45_000);

it('keeps standalone settings and a run without a policy compatible with the existing activity reader', async () => {
  const ws = stage({ adaptive: false, mode: 'build', texts: ['Edit checkout'] });
  const settings = await ws.crew.read();
  expect(settings).toMatchObject({ enabled: true, profiles: { standard: { staffing: 'self' } } });
  const agent = { id: 'saved-agent', name: 'Saved launcher', launchCommand: launch };
  expect(await ws.crew.adaptiveAgent({ host: 'local', agents: [agent], intent: 'deliver' })).toMatchObject({
    agent: { ...agent, launchCommand: launch + ' --auto-checks --policy adaptive-v2 --intent deliver' },
    profile: { name: 'standard', limits: settings.profiles.standard.limits },
  });
  await ws.start();
  await ws.complete();
  const page = await ws.activity();
  expect(page.data.some(row => row.phase === 'opened' && row.workflowRunId === ws.runId && row.attempt === 1)).toBe(true);
  expect(closedTurns(page).length).toBeGreaterThan(0);
  const old = await ws.oldActivity();
  expect(old.data).toEqual(page.data.filter(row => row.phase === 'opened'));
  expect(old.data.every(row => row.endedAt === null && row.outcome === null)).toBe(true);
  expect((await ws.staffing()).data).toEqual([]);
  expect(await ws.crew.read()).toEqual(settings);
}, timeout);

it('does not associate older standalone turns which precede the workflow attempt frame', async () => {
  const ws = stage({ adaptive: false, mode: 'build', texts: ['Edit checkout'] });
  ws.standalone();
  expect(memberIds(ws)).toEqual(['m1']);
  expect((await ws.activity()).data).toEqual([]);
  expect((await ws.staffing()).data).toEqual([]);
}, timeout);

it('links the existing solo agent mode through the real terminal before staffing is needed', async () => {
  const ws = stage({ mode: 'adaptive', texts: ['Edit checkout'] });
  await ws.start();
  await ws.complete();
  const rows = closedTurns(await ws.activity());
  expect(rows.map(row => row.memberId)).toEqual(['m1', 'reporter']);
  expect(rows.every(row => row.workflowRunId === ws.runId && row.stepIndex === 0 && row.attempt === 1)).toBe(true);
  expect(ws.read('src/T1/P1.txt')).toBe('P1\n');
  const receipts = await ws.collect();
  expect(receipts).toHaveLength(4);
  expect(await ws.collect()).toEqual(receipts);
}, timeout);
