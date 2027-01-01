import path from 'node:path';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { readCommand } from '../src/service/protocol.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';
import { crew, request } from '../test-support/client.js';

const policy = { intent: 'deliver' };
const concurrentRecruit = new URL(`data:text/javascript,${encodeURIComponent(`
  import path from 'node:path';
  import { parentPort, workerData } from 'node:worker_threads';
  import { createBoard } from ${JSON.stringify(new URL('../src/board/board.js', import.meta.url).href)};
  import { openDatabase } from ${JSON.stringify(new URL('../src/board/db.js', import.meta.url).href)};
  const { home, who, args, gate } = workerData;
  const db = openDatabase(path.join(home, 'crew.db'));
  const board = createBoard({ db, home, adaptive: { intent: 'deliver' } });
  parentPort.postMessage('ready');
  Atomics.wait(new Int32Array(gate), 0, 0);
  try {
    parentPort.postMessage(board.recruit(who, args));
  } finally {
    db.close();
  }
`)}`);
let run;
afterEach(() => run?.close());

function setup({ members = 1, active = 3, resting, paths = ['a', 'b'], staffing = 'self' } = {}) {
  run = scriptedRun({ members, staffing, limits: { active, total: 5 } });
  const board = createBoard({ db: run.db, home: run.home, adaptive: policy, resting });
  board.claim(run.as('m1'), { id: 'P0' });
  board.planAdd(run.as('m1'), {
    scope: 'phase', reason: 'as asked',
    pieces: paths.map((file, index) => planned(`p${index}`, [index ? 'T2' : 'T1'], [file])),
  });
  const estimate = {
    basis: { kind: 'judgement', evidence: 'Comparable independent file changes' },
    work: paths.map((_, index) => ({ piece: `P${index + 1}`, ms: 50_000 })),
    startupMs: 1000, briefingMs: 1000, integrationMs: 1000, verificationMs: 1000,
    exclusive: [], output: 'One commit with its test', stop: 'Stop when the targeted test passes',
  };
  const args = { config: 'builder', piece: 'P2', reason: 'Independent work', handoff: 'Build your assigned piece', estimate };
  const recruit = (changes, actor = 'm1') => board.recruit(run.as(actor), { ...args, ...changes });
  const records = kind => run.db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind);
  const outcomes = () => records('staffing_outcome').map(row => JSON.parse(row.detail).result);
  const held = id => board.read(run.runId).pieces.find(piece => piece.id === id);
  return { board, args, recruit, records, outcomes, held };
}

describe('adaptive board admission', () => {
  const limited = (board, retryAt) => {
    const number = board.startTurn(run.runId, 'm1');
    board.endTurn(run.runId, 'm1', number, {
      outcome: 'usage_limit', exitCode: 1, conversationId: null, totals: { tokens: false, cost: false },
      tokens: null, costUsd: null, retryAt,
    });
  };

  it('prevents another member and a revived builder using the same provider until the exact reset', () => {
    const { board, recruit } = setup({ members: 2 });
    const reset = '2099-01-01T00:00:00.000Z';
    limited(board, reset);
    expect(() => board.startTurn(run.runId, 'm2')).toThrow(/claude.*usage limit/);
    expect(() => recruit()).toThrow(/claude.*usage limit/);
    board.endMember(run.runId, 'm1', 'failed');
    board.revive(run.runId, ['m1']);
    expect(board.read(run.runId).members[0].status).toBe('failed');
    const later = createBoard({ db: run.db, home: run.home, adaptive: policy, now: () => new Date(reset) });
    later.revive(run.runId, ['m1']);
    expect(later.read(run.runId).members[0].status).toBe('idle');
    expect(later.startTurn(run.runId, 'm2')).toBe(1);
  });

  it.each([['already past', -60_000], ['due now', 0], ['a second away', 1000]])('rests a provider for a minute when its announced reset is %s', (_label, ahead) => {
    setup({ members: 2 });
    const start = Date.parse('2030-01-01T00:00:00.000Z');
    const boardAt = ms => createBoard({ db: run.db, home: run.home, adaptive: policy, now: () => new Date(start + ms) });
    limited(boardAt(0), new Date(start + ahead).toISOString());
    expect(() => boardAt(59_999).startTurn(run.runId, 'm2')).toThrow(/claude.*usage limit/);
    expect(boardAt(60_000).startTurn(run.runId, 'm2')).toBe(1);
  });

  it('refuses invalid provider timestamps before the usage-limited turn is closed', () => {
    const { board } = setup();
    expect(() => limited(board, 'not-a-reset')).toThrow(/retryAt/);
  });

  it('rejects an invalid wait for providers that do not supply a reset', () => {
    setup();
    expect(() => createBoard({ db: run.db, home: run.home, adaptive: policy, usageRestMs: 0 })).toThrow(/usageRestMs/);
  });

  it('restores the existing untimed quota wait from a pre-reset-record turn on adoption', () => {
    setup({ members: 2 });
    limited(run.board, null);
    const restored = createBoard({ db: run.db, home: run.home, adaptive: policy });
    restored.endUnfinishedTurns(run.runId);
    expect(() => restored.startTurn(run.runId, 'm2')).toThrow(/claude.*usage limit/);
  });

  it('does not automatically recruit a provider at its limit and records why', () => {
    const { board, args } = setup();
    limited(board, null);
    const automatic = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver', autoEval: true, barrier: true } });
    expect(automatic.evaluateStaffing(run.runId, { requester: 'm1', ...args })).toMatchObject({ action: 'keep', code: 'usage_limit' });
    expect(automatic.read(run.runId).members).toHaveLength(1);
  });

  it('refuses a direct wake of an exhausted builder even while it holds a claim', () => {
    const { board } = setup({ members: 2 });
    limited(board, null);
    board.setStatus(run.runId, 'm1', 'waiting');
    expect(() => board.wake(run.as('m2'), { id: 'm1', text: 'Go on' })).toThrow(/claude.*usage limit/);
  });

  it.each(['subject', 'detail'])('rejects an invalid persisted cooldown %s', field => {
    const { board } = setup();
    limited(board, null);
    run.db.prepare(`UPDATE events SET ${field} = 'invalid' WHERE kind = 'provider_limit'`).run();
    expect(() => board.startTurn(run.runId, 'm1')).toThrow(/provider_limit/);
  });

  it.each([
    ['unknown configuration', 'self', { config: 'missing' }, /configuration/],
    ['unknown piece', 'self', { piece: 'P90' }, /no piece P90/],
    ['missing estimate', 'self', { estimate: undefined }, /piece.*estimate/],
    ['fixed staffing', 'fixed', {}, /fixed staffing/],
  ])('refuses %s without recording a decision', (_name, staffing, changes, error) => {
    const { recruit } = setup({ staffing });
    const before = dump(run.db);
    expect(() => recruit(changes)).toThrow(error);
    expect(dump(run.db)).toEqual(before);
  });

  it.each([true, false])('counts only the selected starter in a new adaptive round (ready=%s)', ready => {
    const { board } = setup({ members: 2 });
    const { run: row, members } = board.read(run.runId);
    if (ready) for (const member of members) mkdirSync(member.worktree, { recursive: true });
    board.setRun(run.runId, { status: 'reported' });
    board.newRound(run.runId, {
      brief: BRIEF,
      found: { ...readUnits({ brief: BRIEF, worktree: row.run_worktree }), intent: 'deliver' },
      profile: row.profile,
      projectConfig: row.project_config,
    });
    expect(board.startedIn(run.runId)).toBe(1);
  });

  it('reserves a preparing member and its piece, then replays the request without writes', () => {
    const { board, recruit, held, records } = setup();
    const reply = recruit();
    expect(reply).toMatchObject({ decision: 'D1', action: 'recruit', code: 'gain', memberId: 'm2', pieceId: 'P2', replayed: false });
    expect(reply.withMs).toBeLessThan(reply.withoutMs);
    expect(held('P2')).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    expect(board.resumeStarts(run.runId)).toEqual(['m2']);
    expect(records('claim').at(-1)).toMatchObject({ actor: 'm2', subject: 'P2' });
    const before = dump(run.db);
    expect(recruit()).toEqual({ ...reply, replayed: true });
    expect(dump(run.db)).toEqual(before);
  });

  it('records no gain once and re-evaluates a refusal when the board changes', () => {
    const { board, args, recruit, records } = setup();
    const request = { estimate: { ...args.estimate, startupMs: 500_000 } };
    const stable = Object.fromEntries(dump(run.db));
    const reply = recruit(request);
    expect(reply).toMatchObject({ action: 'keep', code: 'no_gain', memberId: null, replayed: false });
    const [decision] = records('staffing_decision');
    expect(decision).toMatchObject({ subject: 'D1' });
    const journalOnly = {
      ...stable,
      events: [...stable.events, decision],
      counters: [...stable.counters, { run_id: run.runId, name: 'decision', next: 2 }],
      sqlite_sequence: stable.sqlite_sequence.map(row => row.name === 'events' ? { ...row, seq: row.seq + 1 } : row),
    };
    expect(Object.fromEntries(dump(run.db))).toEqual(journalOnly);
    const after = dump(run.db);
    expect(recruit(request)).toEqual({ ...reply, replayed: true });
    expect(dump(run.db)).toEqual(after);
    board.pieceAmend(run.as('m1'), { id: 'P2', goal: 'Build and verify the second output' });
    expect(recruit(request)).toMatchObject({ decision: 'D2', replayed: false });
  });

  it.each([false, true])('admits only one request for the last slot (separate connection=%s)', async separate => {
    const { board, args, recruit, records } = setup({ members: 2, paths: ['a', 'b', 'c', 'd'] });
    board.claim(run.as('m2'), { id: 'P2' });
    // The new worker can complete both short tasks while the two held tasks finish.
    const estimate = { ...args.estimate, work: args.estimate.work.map((task, index) => ({
      ...task, ms: index < 2 ? 80_000 : 40_000,
    })) };
    const requests = [['m1', 'P3'], ['m2', 'P4']];
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const workers = separate ? requests.map(([member, piece]) => new Worker(concurrentRecruit, {
      workerData: { home: run.home, who: run.as(member), args: { ...args, piece, estimate }, gate: gate.buffer },
    })) : [];
    try {
      let both;
      if (separate) {
        await Promise.all(workers.map(worker => once(worker, 'message')));
        const replies = Promise.all(workers.map(worker => once(worker, 'message')));
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        both = (await replies).flat();
      } else {
        both = await Promise.all(requests.map(([member, piece]) => Promise.resolve().then(() => recruit({ piece, estimate }, member))));
      }
      expect(both.map(reply => reply.code).sort()).toEqual(['active_limit', 'gain']);
      expect(board.resumeStarts(run.runId)).toEqual(['m3']);
      expect(records('staffing_decision')).toHaveLength(2);
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }
  });

  it('rolls back the decision, claim, handoff and capacity together if the write fails', () => {
    const { recruit } = setup();
    run.db.exec("CREATE TRIGGER fail_admission BEFORE INSERT ON events WHEN NEW.kind = 'staffing_decision' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const before = dump(run.db);
    expect(() => recruit()).toThrow(/injected/);
    expect(dump(run.db)).toEqual(before);
  });

  it.each([false, true])('uses an idle peer before recruiting except at a usage limit (resting=%s)', resting => {
    const { board, recruit, held } = setup({ members: 2, resting: () => new Set(resting ? ['m2'] : []) });
    expect(() => board.wake(run.as('m1'), { id: 'm2', text: 'Help' })).toThrow(/recruit/);
    expect(recruit()).toMatchObject(resting
      ? { action: 'recruit', memberId: 'm3' }
      : { action: 'wake', memberId: 'm2' });
    if (!resting) {
      expect(held('P2').claimed_by).toBe('m2');
      expect(board.inbox(run.as('m2'), { page: 1, size: 20 }).items[0].text).toContain('Build your assigned piece');
    }
  });

  it.each(['merged', 'start_failed', 'released', 'retired', 'failed', 'taken back'])('observes %s once', disposition => {
    const { board, recruit, outcomes, held } = setup();
    const decision = recruit();
    if (disposition === 'merged') {
      board.merged(run.runId, { piece: 'P2', changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built' });
    } else if (disposition === 'start_failed') {
      board.startFailed(run.runId, 'm2', 'Could not start');
      board.startFailed(run.runId, 'm2', 'Repeated callback');
      expect(held('P2')).toMatchObject({ status: 'open', releases: 0 });
      expect(board.inbox(run.as('m1'), { page: 1, size: 20 }).items[0].text).toContain('Could not start');
    } else if (disposition === 'released') board.release(run.as('m2'), { reason: 'Returning work' });
    else if (disposition === 'retired') board.retire(run.as('m2'), { reason: 'Finished turn' });
    else if (disposition === 'failed') board.endMember(run.runId, 'm2', 'failed');
    else board.releaseByService(run.runId, 'P2', 'Taking work back');
    expect(outcomes()).toEqual([['merged', 'start_failed'].includes(disposition) ? disposition : 'released']);
    const before = dump(run.db);
    const again = recruit();
    expect(again).toEqual({ ...decision, replayed: true, next: expect.stringContaining('reservation has ended') });
    expect(again.next).toContain(`P2 is ${disposition === 'merged' ? 'merged' : 'open'}`);
    expect(again.next).not.toContain('prepares');
    expect(dump(run.db)).toEqual(before);
  });

  it('names the present holder when a repeated request had its reservation ended', () => {
    const { board, recruit } = setup();
    recruit();
    board.startFailed(run.runId, 'm2', 'Could not start');
    board.merged(run.runId, { piece: 'P1', changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built' });
    board.claim(run.as('m1'), { id: 'P2' });
    expect(recruit()).toMatchObject({ decision: 'D1', replayed: true, next: expect.stringContaining('P2 is claimed by m1') });
  });

  it.each([1, 2])('tells the reserved peer its output and stop condition, whole and before a long handoff (members=%s)', members => {
    const { board, args, recruit } = setup({ members });
    const estimate = { ...args.estimate, output: 'o'.repeat(200), stop: 's'.repeat(200) };
    const handoff = 'h'.repeat(4000);
    expect(recruit({ estimate, handoff })).toMatchObject({ action: members === 1 ? 'recruit' : 'wake', memberId: 'm2' });
    const bodies = run.db.prepare("SELECT body FROM messages WHERE to_member = 'm2' ORDER BY id").pluck().all();
    expect(bodies.every(body => body.length <= 2000)).toBe(true);
    expect(bodies[0]).toContain(`Output: ${estimate.output}\nStop: ${estimate.stop}\n`);
    expect(bodies.join('')).toContain(handoff);
    expect(board.read(run.runId).pieces.find(piece => piece.id === 'P2').claimed_by).toBe('m2');
  });

  it.each([['a', 'P1', 'm1'], ['b', 'P2', null]])('names the units and paths of work attached on %s, and widens nothing', (file, pieceId, memberId) => {
    const { board, held } = setup();
    const { paths, covers } = held(pieceId);
    board.pieceAdd(run.as('m1'), { ...planned('discovery', ['T1', 'T2'], [file, 'other/y.js']), merge_after: [] });
    const told = memberId === null ? held(pieceId).goal : board.inbox(run.as(memberId), { page: 1, size: 20 }).items[0].text;
    expect(told).toContain('Units: T1, T2');
    expect(told).toContain(`Paths: ${file}, other/y.js`);
    expect(told).toContain('crew piece amend');
    expect(held(pieceId)).toMatchObject({ paths, covers });
  });

  it('refuses attached work whose units and paths no longer fit the goal, and changes nothing', () => {
    const { board, held } = setup();
    const addition = { ...planned('discovery', ['T2'], ['b']), merge_after: [] };
    // Title and goal alone would fit; what is named beside them does not.
    const room = 4000 - '\n\n'.length - `${addition.title}: ${addition.goal}`.length;
    board.pieceAmend(run.as('m1'), { id: 'P2', goal: 'g'.repeat(room) });
    expect(held('P2').goal).toHaveLength(room);
    const before = dump(run.db);
    expect(() => board.pieceAdd(run.as('m1'), addition)).toThrow(/4000-character goal/);
    expect(dump(run.db)).toEqual(before);
  });

  it.each([['a', 'P1', 'm1'], ['b', 'P2', null]])('attaches related work on %s to its existing owner', (file, pieceId, memberId) => {
    const { board, held, records } = setup();
    const added = board.pieceAdd(run.as('m1'), {
      ...planned('discovery', [file === 'a' ? 'T1' : 'T2'], [file.toUpperCase()]), merge_after: [],
    });
    expect(added).toMatchObject({ action: 'attach', code: 'related_piece', pieceId, memberId });
    expect(board.read(run.runId).pieces).toHaveLength(3);
    expect(records('staffing_decision')).toHaveLength(1);
    if (memberId === null) expect(held(pieceId).goal).toContain('Build discovery');
    else expect(board.inbox(run.as(memberId), { page: 1, size: 20 }).items[0].text).toContain('Build discovery');
  });

  it('canonicalizes paths when comparing claim, amend and admission', () => {
    const { board, recruit } = setup({ members: 2, paths: ['A', 'a', 'c'] });
    expect(() => board.claim(run.as('m2'), { id: 'P2' })).toThrow(/overlap/);
    expect(recruit()).toMatchObject({ action: 'keep', code: 'path_conflict' });
    expect(board.claim(run.as('m2'), { id: 'P3' }).status).toBe('claimed');
    expect(() => board.pieceAmend(run.as('m2'), { id: 'P3', paths: ['a'] })).toThrow(/overlap/);
  });

  it('accepts a valid estimate and rejects invalid estimates over the protocol and CLI', async () => {
    const { board, args } = setup();
    expect(readCommand('recruit', args).args).toEqual(args);
    expect(() => readCommand('recruit', { ...args, estimate: { ...args.estimate, startupMs: -1 } })).toThrow(/estimate/);
    const socketPath = socketPathFor(run.home, run.runId);
    const server = createCrewServer({ board, socketPath, runId: run.runId });
    const token = run.members[0].token;
    const env = { CREW_SOCKET: socketPath, CREW_TOKEN: token };
    const prefix = ['recruit', '--config', 'builder', '--piece', 'P2', '--reason', 'Independent work', '--handoff', 'Handoff', '--estimate'];
    await server.listen();
    try {
      expect((await crew(env, [...prefix, '{'])).stderr).toContain('--estimate');
      expect((await request(socketPath, token, 'recruit', { ...args, estimate: {} })).code).toBe(2);
      expect((await crew(env, [...prefix, JSON.stringify(args.estimate)])).result).toMatchObject({ action: 'recruit' });
    } finally {
      await server.close();
    }
  });
});
