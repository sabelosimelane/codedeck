/** Peers in a running adaptive crew: started, recovered, given up and retired. Agents are scripted, names invented. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createServices } from '../src/services/stack.js';
import { BIN, project } from '../test-support/project.js';
import { git, writeFiles } from '../test-support/repo.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const FILE = '.codedeck/runs/1234abcd/obligations.json';
const ARGS = ['--brief', 'brief.md', '--profile', 'standard', '--auto-checks', '--policy', 'adaptive-v1', '--intent', 'deliver'];
const TWO = ['Build the export', 'Build the filter'];
let at;
afterEach(async () => { await at?.remove(); at = null; });

function setup({ mode = 'staffing', texts = TWO, limits = {}, files = {} } = {}) {
  at = project({ staffing: 'self', mode, plan: '## Phase 1: Old\n- [x] Done\n', limits: { active: 2, total: 2, ...limits } });
  const contents = `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: texts.map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: hash(texts.join('\n')), line: index + 1, section: null },
  })) })}\n`;
  writeFiles(at.worktree, {
    [FILE]: contents,
    'brief.md': `Work on this request.\nOBLIGATIONS ${FILE} sha256=${hash(contents)}\n`,
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    ...files,
  });
}
const brief = () => at.read('brief.md');
const members = () => at.rows('members').filter(member => member.id !== 'reporter');
const events = kind => at.rows('events').filter(event => event.kind === kind);
const details = kind => events(kind).map(event => ({ id: event.subject, ...JSON.parse(event.detail) }));
const works = () => at.rows('pieces').filter(piece => piece.kind === 'work');
const spans = id => at.rows('turns').filter(turn => turn.member_id === id).map(turn => [Date.parse(turn.started_at), Date.parse(turn.ended_at)]);
const replies = () => readFileSync(`${at.env.STANDIN_LOG}.staffing`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const builderTurns = () => at.turns().filter(turn => turn.member !== 'reporter').map(turn => turn.member);
const expectBuilt = () => {
  expect(works().map(piece => piece.status)).toEqual(works().map(() => 'merged'));
  for (const piece of works()) expect(at.read(`${piece.paths[0]}${piece.id}.txt`)).toBe(`${piece.id}\n`);
};

it('automatically staffs a v2 plan while the first builder is still working and reports the decision', () => {
  setup({ mode: 'staffing-auto' });
  const result = at.run(ARGS.map(arg => arg === 'adaptive-v1' ? 'adaptive-v2' : arg));
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(events('staffing_decision').map(event => event.actor)).toEqual(['service']);
  expect(details('staffing_decision')).toMatchObject([{ action: 'recruit', pieceId: 'P2', gainMs: 300000 }]);
  expect(details('staffing_outcome')).toMatchObject([{ result: 'merged' }]);
  const [[one], [two]] = [spans('m1'), spans('m2')];
  expect(Math.max(one[0], two[0])).toBeLessThan(Math.min(one[1], two[1]));
  expect(result.stdout).toMatch(/Staffing.*P2.*recruit.*gain.*300/);
}, 60_000);

it('accepts an in-turn estimate through the member CLI after a plan abstention', () => {
  setup({ mode: 'staffing-revise' });
  const result = at.run(ARGS.map(arg => arg === 'adaptive-v1' ? 'adaptive-v2' : arg));
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(details('staffing_estimate')).toMatchObject([{ abstain: true, revision: 1 }, { abstain: false, revision: 2 }]);
  expect(details('staffing_decision')).toMatchObject([
    { action: 'keep', code: 'no_basis' }, { action: 'recruit', code: 'gain', memberId: 'm2' },
  ]);
  expect(details('staffing_outcome')).toMatchObject([{ result: 'merged' }]);
  expect(builderTurns().sort()).toEqual(['m1', 'm2']);
}, 60_000);

it('builds two independent pieces side by side with a recruited peer, and lands both', () => {
  setup();
  const result = at.run(ARGS);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(replies()).toEqual([expect.objectContaining({ decision: 'D1', action: 'recruit', code: 'gain', pieceId: 'P2', memberId: 'm2', replayed: false })]);
  expect(details('staffing_decision')).toEqual([expect.objectContaining({ id: 'D1', action: 'recruit', withoutMs: 840_000, withMs: 540_000, gainMs: 300_000, addedAgentMs: 180_000 })]);
  expect(details('staffing_outcome')).toEqual([expect.objectContaining({ id: 'D1', result: 'merged' })]);
  expect(events('merged_by').map(event => [event.actor, event.subject]).sort()).toEqual([['m1', 'P1'], ['m2', 'P2']]);
  // Both were at work at one time: the turn of each began before the other's ended.
  const [[one], [two]] = [spans('m1'), spans('m2')];
  expect(Math.max(one[0], two[0])).toBeLessThan(Math.min(one[1], two[1]));
  expect(builderTurns().sort()).toEqual(['m1', 'm2']);
  const peer = at.turns().find(turn => turn.member === 'm2');
  expect(peer.holds).toBe('work');
  expect(peer.prompt).toContain('You already hold P2');
  expect(peer.prompt).toContain('Build only the second part.');
  // What it was admitted on: its output and when it stops.
  expect(peer.prompt).toContain('Output: The committed folder of this piece.');
  expect(peer.prompt).toContain('Stop: When the piece is merged.');
}, 60_000);

it('keeps a small request with one member, and stores no decision', () => {
  setup({ texts: ['Move the button'] });
  const result = at.run(ARGS);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(members().map(member => member.id)).toEqual(['m1']);
  expect(builderTurns()).toEqual(['m1']);
  expect(events('staffing_decision')).toEqual([]);
}, 60_000);

it('stays with one member when a peer would finish no earlier', () => {
  setup({ mode: 'staffing-no-gain' });
  const result = at.run(ARGS);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(members().map(member => member.id)).toEqual(['m1']);
  expect(builderTurns()).toEqual(['m1']);
  expect(replies()).toEqual([expect.objectContaining({ action: 'keep', code: 'no_gain', memberId: null })]);
  expect(details('staffing_decision')).toEqual([expect.objectContaining({ action: 'keep', code: 'no_gain', withoutMs: 540_000, withMs: 540_000, gainMs: 0 })]);
  expect(events('staffing_outcome')).toEqual([]);
}, 60_000);

it('gives up a peer that cannot be prepared, once, and its piece is built by the one there is', async () => {
  setup();
  const services = createServices({ home: at.home });
  const started = [];
  const start = async (worktree, options) => {
    started.push(options.identity.member);
    if (options.identity.member !== 'm1') throw new Error('the port is taken');
    return services.start(worktree, options);
  };
  const crew = await at.crew({ autoChecks: true, adaptive: { intent: 'deliver' }, services: { ...services, start } });
  crew.post({ type: 'brief', brief: brief() });
  expect(await crew.advance()).toEqual({ status: 'complete' });
  expectBuilt();
  expect(started).toEqual(['m1', 'm2']);
  expect(members().map(member => [member.id, member.status])).toEqual([['m1', expect.stringMatching(/idle|waiting/)], ['m2', 'failed']]);
  expect(existsSync(members()[1].worktree)).toBe(false);
  expect(details('staffing_decision')).toHaveLength(1);
  expect(details('staffing_outcome')).toEqual([expect.objectContaining({ id: 'D1', result: 'start_failed' })]);
  expect(events('merged_by').map(event => event.actor)).toEqual(['m1', 'm1']);
  // The failure costs no turn of its own.
  expect(builderTurns()).toEqual(['m1']);
  expect(at.printed.join('\n')).toContain('m2 could not be prepared');
}, 60_000);

/** `npm ci` is the setup of a project with a lock file: here it stops at m2 until `gate` is gone. */
function slowSetup() {
  setup({ files: { 'package-lock.json': '{}\n' } });
  const [gate, calls] = ['gate', 'npm-calls'].map(name => path.join(at.folder.root, name));
  writeFiles(at.folder.root, {
    gate: '',
    'bin/npm': `#!/bin/sh\necho "$(basename "$PWD") $1" >> "${calls}"\n[ "$1" = ci ] || exit 0\ncase "$PWD" in */m2) while [ -f "${gate}" ]; do sleep 0.05; done;; esac\n`,
  });
  chmodSync(path.join(at.folder.root, 'bin/npm'), 0o755);
  return { gate, preparing: () => existsSync(calls) && readFileSync(calls, 'utf8').includes('m2 ci') };
}
async function killedWhilePreparing() {
  const { gate, preparing } = slowSetup();
  const child = spawn(process.execPath, [BIN, 'run', ...ARGS], { cwd: at.worktree, env: at.env, stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    await vi.waitFor(() => expect(preparing()).toBe(true), { timeout: 20_000, interval: 50 });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  expect(members().map(member => [member.id, member.status])).toEqual([['m1', 'working'], ['m2', 'preparing']]);
  rmSync(gate);
}

it('goes on with the peer it had reserved after it was killed, without a second start', async () => {
  await killedWhilePreparing();
  const [reserved] = details('staffing_decision');
  const result = at.run(ARGS);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(members().map(member => member.id)).toEqual(['m1', 'm2']);
  expect(details('staffing_decision')).toEqual([reserved]);
  expect(events('joined').map(event => event.subject)).toEqual(['m1', 'm2']);
  expect(events('claim').filter(event => event.subject === 'P2')).toHaveLength(1);
  expect(events('merged_by').find(event => event.subject === 'P2').actor).toBe('m2');
  expect(details('staffing_outcome')).toEqual([expect.objectContaining({ id: 'D1', result: 'merged' })]);
}, 90_000);

it('gives the reserved peer up after a kill when its unfinished folder cannot be removed', async () => {
  await killedWhilePreparing();
  // Git refuses to remove a locked worktree.
  git(at.worktree, 'worktree', 'lock', members()[1].worktree);
  const result = at.run(ARGS);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expectBuilt();
  expect(members().map(member => [member.id, member.status])[1]).toEqual(['m2', 'failed']);
  expect(details('staffing_outcome')).toEqual([expect.objectContaining({ id: 'D1', result: 'start_failed' })]);
  expect(events('merged_by').map(event => event.actor)).toEqual(['m1', 'm1']);
  expect(existsSync(members()[1].worktree)).toBe(true);
}, 90_000);

it('begins the next round with one member, keeps what the other left, and has room for a peer again', () => {
  setup();
  const first = at.run(ARGS);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const left = members()[1].worktree;
  writeFiles(left, { 'half.txt': 'half done\n' });
  const second = at.run(ARGS);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expectBuilt();
  expect(members().map(member => [member.id, member.status])).toEqual([
    ['m1', expect.stringMatching(/idle|waiting/)], ['m2', 'retired'], ['m3', expect.stringMatching(/idle|waiting/)],
  ]);
  expect(existsSync(left)).toBe(false);
  const kept = git(at.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew/').split('\n').filter(ref => ref.includes('/kept/'));
  expect(kept).toHaveLength(1);
  expect(git(at.main, 'show', `${kept[0]}:half.txt`)).toBe('half done');
  expect(events('joined').map(event => [event.subject, event.detail])).toEqual([['m1', '1'], ['m2', '1'], ['m1', '2'], ['m3', '2']]);
}, 90_000);
