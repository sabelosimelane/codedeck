import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createProcessLog } from '../src/processes.js';
import { createMerge } from '../src/merge.js';
import { turnsToGive } from '../src/staffing.js';
import { mergeRun } from '../test-support/merge.js';
import { BIN, project } from '../test-support/project.js';
import { git, temporaryFolder, writeFiles } from '../test-support/repo.js';

let run, at;
afterEach(async () => {
  run?.close();
  run = undefined;
  await at?.remove();
  at = undefined;
});

it.each(['before the ref moves', 'after the ref moves', 'never'])('fences a claim revoked %s', async when => {
  run = await mergeRun();
  const file = 'src/form/form.js';
  run.build('P1', { [file]: 'export const value = 1;\n' });
  const baseline = run.integration();
  const begin = run.board.beginFinish;
  const calls = [];
  const board = {
    ...run.board,
    beginFinish: who => ({ ...begin(who), generation: 3 }),
    landable(runId, piece, generation) {
      expect([runId, piece, generation]).toEqual([run.runId, 'P1', 3]);
      const moved = run.integration() !== baseline;
      calls.push(moved);
      return when === 'never' || (when === 'after the ref moves' && !moved);
    },
  };
  const merge = createMerge({ board, runId: run.runId, home: run.home, services: { env: async () => ({}) }, inWorkflow: () => false });
  const finishing = merge.finish(run.who, { summary: 'built' });
  if (when === 'never') {
    await expect(finishing).resolves.toMatchObject({ piece: 'P1' });
    expect(calls).toEqual([false, true]);
    expect(run.integration()).not.toBe(baseline);
  } else {
    await expect(finishing).rejects.toThrow(/revoked/);
    expect(calls).toEqual(when === 'before the ref moves' ? [false] : [false, true]);
    expect(run.integration()).toBe(baseline);
    expect(run.run().integration_commit).toBe(baseline);
    expect(run.piece('P1').status).not.toBe('merged');
    expect(existsSync(path.join(run.worktree, file))).toBe(false);
  }
});

it('gives the remaining open piece to an idle peer while a revoked turn is still ending', () => {
  const chosen = turnsToGive({
    members: [{ id: 'm1', status: 'idle' }, { id: 'm2', status: 'working' }],
    pieces: [{ id: 'P1', kind: 'work', status: 'open', paths: ['src/filter.js'], depends_on: [] }],
    sharedPaths: [], unread: new Set(), asking: new Set(), uncovered: 0,
    running: new Set(['m2']), resting: new Set(['m2']),
  });
  expect(chosen).toEqual(['m1']);
});

const hash = value => createHash('sha256').update(value).digest('hex');
function setup() {
  at = project({ staffing: 'self', mode: 'investigate', plan: '## Phase 1: Old\n- [x] Done\n', limits: { active: 2, total: 2, turnMinutes: 5 } });
  // Exercise graceful process-group stops even when Vitest itself was launched from tmux.
  delete at.env.TMUX;
  delete at.env.TMUX_PANE;
  const file = '.codedeck/runs/1234abcd/obligations.json';
  const contents = JSON.stringify({
    version: 1, intent: 'deliver', progressFile: null,
    obligations: ['Build the export', 'Build the filter'].map((text, index) => ({
      id: `O${index + 1}`, text, occurrence: 1, phase: null,
      source: { path: 'request', digest: hash(text), line: index + 1, section: null },
    })),
  });
  writeFiles(at.worktree, {
    [file]: contents,
    'brief.md': `Work on this request.\nOBLIGATIONS ${file} sha256=${hash(contents)}\n`,
    'investigation.test.cjs': `const { test } = require('node:test');
const assert = require('node:assert/strict');
test('stale export hides rows', () => assert.equal(0, 1));
test('fresh export includes rows', () => assert.equal(1, 1));
test('peer check waits', async () => {
  require('node:fs').writeFileSync(${JSON.stringify(at.env.STANDIN_LOG + '.check-started')}, '');
  await new Promise(resolve => setTimeout(resolve, 8000));
});
`,
    'normal.test.cjs': "require('node:test')('normal piece check', () => {});\n",
    'package.json': JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }),
  });
}

it('stops a live redundant peer while the confirming turn runs and preserves its work and usage', async () => {
  setup();
  at.env.STANDIN_HANG_CHECK = '1';
  const crew = await at.crew({ autoChecks: true, adaptive: { intent: 'deliver' } });
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  const result = await crew.advance(AbortSignal.timeout(22_000)).catch(error => ({ error: error.message }));
  const runId = at.rows('crew_runs')[0].id;
  const logs = at.rows('turns').map(turn => readFileSync(path.join(at.home, 'runs', runId,
    'members', turn.member_id, `${turn.round}-turn-${turn.number}.log`), 'utf8'));
  const markers = `${at.env.STANDIN_LOG}.stops`;
  const stopLog = existsSync(markers) ? readFileSync(markers, 'utf8') : 'no stop log';
  const observed = at.rows('events').filter(event => /^(stop_|check_|evidence)/.test(event.kind))
    .map(({ kind, subject, actor, detail }) => {
      const { result, reason, via, ok } = JSON.parse(detail);
      return { kind, subject, actor, result, reason, via, ok };
    });
  expect(result, [...at.printed, ...logs, stopLog, JSON.stringify(observed)].join('\n')).toEqual({ status: 'complete' });
  const stops = readFileSync(`${at.env.STANDIN_LOG}.stops`, 'utf8');
  expect(stops).toContain('started');
  expect(stops).toContain('stopped before confirmer returned');
  expect(stops).toContain('finish refused');
  expect(stops).toContain('release refused');
  expect(stops).toContain('evidence refused');
  const events = at.rows('events');
  const requested = events.find(event => event.kind === 'stop_requested');
  const confirmed = events.find(event => event.kind === 'stop_confirmed');
  const peerCheck = events.find(event => event.kind === 'check_run' && event.actor === 'm2');
  expect(peerCheck).toBeDefined();
  expect(JSON.parse(events.find(event => event.kind === 'check_result' && event.subject === peerCheck.subject).detail))
    .toMatchObject({ result: 'interrupted' });
  expect(confirmed).toMatchObject({ subject: requested.subject });
  expect(JSON.parse(confirmed.detail)).toMatchObject({ via: 'turn_ended', tailTokens: null });
  const [peer, ...later] = at.rows('turns').filter(turn => turn.member_id === 'm2');
  expect(peer).toMatchObject({ outcome: 'stopped', input_tokens: 10, output_tokens: 5 });
  expect(peer.ended_at).not.toBeNull();
  const confirmer = at.rows('turns').find(turn => turn.member_id === 'm1' && turn.started_at <= requested.at && turn.ended_at >= requested.at);
  expect(peer.ended_at <= confirmer.ended_at).toBe(true);
  expect(later.every(turn => turn.started_at >= confirmed.at)).toBe(true);
  expect(events.filter(event => event.kind === 'staffing_decision' && event.id > requested.id && event.id < confirmed.id)).toEqual([]);
  const kept = git(at.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew/').split('\n').find(ref => ref.includes('/kept/m2-'));
  expect(git(at.main, 'show', `${kept}:investigation-note.txt`)).toBe('partial finding');
  const unrelated = at.rows('pieces').find(piece => piece.status === 'merged' && piece.covers.includes('T2'));
  expect(unrelated).toBeDefined();
}, 40_000);

it('blocks a slow stopping slot while the other member builds the unrelated unit', async () => {
  setup();
  at.env.STANDIN_STOP_DELAY = '4000';
  const crew = await at.crew({ autoChecks: true, adaptive: { intent: 'deliver' }, stopMs: 30 });
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  const result = await crew.advance(AbortSignal.timeout(22_000)).catch(error => ({ error: error.message }));
  const runId = at.rows('crew_runs')[0].id;
  const logs = at.rows('turns').map(turn => readFileSync(path.join(at.home, 'runs', runId,
    'members', turn.member_id, `${turn.round}-turn-${turn.number}.log`), 'utf8'));
  const markers = `${at.env.STANDIN_LOG}.stops`;
  const stopLog = existsSync(markers) ? readFileSync(markers, 'utf8') : 'no stop log';
  const observed = at.rows('events').filter(event => /^(stop_|check_|evidence)/.test(event.kind))
    .map(({ kind, subject, actor, detail }) => {
      const { result, reason, via, ok } = JSON.parse(detail);
      return { kind, subject, actor, result, reason, via, ok };
    });
  expect(result, [...at.printed, ...logs, stopLog, JSON.stringify(observed)].join('\n')).toEqual({ status: 'complete' });
  const events = at.rows('events');
  const blocked = events.find(event => event.kind === 'stop_unconfirmed');
  const ended = events.find(event => event.kind === 'stop_confirmed');
  expect(blocked?.subject).toBe(ended?.subject);
  expect(blocked.id).toBeLessThan(ended.id);
  expect(at.printed.some(line => line.includes('has not stopped'))).toBe(true);
  const unrelated = at.rows('pieces').find(piece => piece.status === 'merged' && piece.covers.includes('T2'));
  expect(events.find(event => event.kind === 'merged_by' && event.subject === unrelated.id))
    .toMatchObject({ actor: 'm1', id: expect.any(Number) });
  expect(events.find(event => event.kind === 'merged_by' && event.subject === unrelated.id).id).toBeLessThan(ended.id);
}, 45_000);

it('confirms an outstanding stop after restarting without stopping the next turn', async () => {
  setup();
  at.env.STANDIN_STOP_DELAY = '4000';
  const args = ['--brief', 'brief.md', '--profile', 'standard', '--auto-checks', '--policy', 'adaptive-v1', '--intent', 'deliver'];
  const child = spawn(process.execPath, [BIN, 'run', ...args], { cwd: at.worktree, env: at.env, stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await vi.waitFor(() => {
      expect(readFileSync(`${at.env.STANDIN_LOG}.stops`, 'utf8')).toContain('signal received');
    }, { timeout: 12_000, interval: 30 });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const events = () => at.rows('events');
  const requested = events().find(event => event.kind === 'stop_requested');
  expect(requested).toBeDefined();
  expect(events().filter(event => event.kind === 'stop_confirmed')).toEqual([]);
  const result = at.run(args);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const [confirmed] = events().filter(event => event.kind === 'stop_confirmed');
  expect(confirmed.subject).toBe(requested.subject);
  expect(JSON.parse(confirmed.detail)).toMatchObject({ via: 'restart', tailTokens: null });
  expect(at.rows('turns').filter(turn => turn.outcome === 'stopped' && turn.started_at >= confirmed.at)).toEqual([]);
}, 45_000);

// Only an exact record can tell a start one second off from its own.
it('does not signal a replacement process with the same PID and a different start', async () => {
  const folder = temporaryFolder();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await once(child, 'spawn');
    const started = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    const previous = new Date(Date.parse(`${started} UTC`) - 1000).toUTCString().replace(' GMT', '');
    writeFiles(folder.root, { [`${child.pid}.json`]: JSON.stringify({ pid: child.pid, started: previous, exact: true }) });
    expect(await createProcessLog(folder.root).endLeftovers()).toEqual([]);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  } finally {
    child.kill('SIGKILL');
    await exited;
    folder.remove();
  }
});
