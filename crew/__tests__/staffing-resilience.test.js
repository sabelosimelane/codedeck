import { afterEach, describe, expect, it } from 'vitest';
import { admit } from '../src/admission.js';
import { createBoard } from '../src/board/board.js';
import { activeTurnMs } from '../src/board/recovery.js';
import { turnsToGive } from '../src/staffing.js';
import { planned, scriptedRun } from '../test-support/board.js';

let run;
afterEach(() => run?.folder.remove());

const workPiece = (id, paths, status = 'open', claimed_by = null) => ({
  id, kind: 'work', title: id, goal: id, covers: ['T1'], paths, depends_on: [], merge_after: [],
  status, claimed_by, turns_used: 0, releases: 0,
});

describe('Phase 4 staffing resilience', () => {
  it('prunes already-merged pieces from a valid estimate instead of returning stale_estimate', () => {
    const pieces = [
      workPiece('P1', ['a.js'], 'merged'),
      workPiece('P2', ['b.js'], 'claimed', 'm1'),
      workPiece('P3', ['c.js'], 'open'),
    ];
    const estimate = {
      basis: { kind: 'comparable', evidence: 'P1 took 5 minutes' },
      work: [{ piece: 'P1', ms: 300_000 }, { piece: 'P2', ms: 480_000 }, { piece: 'P3', ms: 480_000 }],
      startupMs: 60_000, briefingMs: 30_000, integrationMs: 30_000, verificationMs: 0,
      exclusive: [{ resource: 'db', pieces: ['P1', 'P2'] }],
      output: 'c.js with tests', stop: 'tests pass',
    };
    const res = admit({
      request: { requester: 'm1', pieceId: 'P3' },
      estimate,
      units: ['T1'],
      pieces,
      members: [{ id: 'm1', status: 'working', resting: false }],
      sharedPaths: [],
      limits: { active: 4, total: 4, turnsPerPiece: 8 },
      started: 1,
      budget: { minutes: { used: 5, limit: 60 }, tokens: { used: 0, limit: null, unknownTurns: 0 } },
    });
    expect(res.action).toBe('recruit');
    expect(res.code).toBe('gain');
  });

  it('gives a place back after a failed start, but only twice in a round', () => {
    run = scriptedRun(); // At most 3 members in a round; m1 and m2 were started.
    const link = { workflowRunId: '12345678-0000-4000-8000-000000000001', stepIndex: 0, attempt: 1 };
    const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver', autoEval: true }, currentLink: () => link });
    const who = run.as('m1');
    // With m2 gone, only a newcomer can take the second piece.
    board.endMember(run.runId, 'm2', 'retired');
    board.claim(who, { id: 'P0' });
    board.planAdd(who, {
      scope: 'phase', reason: 'split',
      pieces: [planned('a', ['T1'], ['a.js']), planned('b', ['T2'], ['b.js'])],
      staffing: [{ piece: 'b', config: 'builder', reason: 'independent', handoff: 'build b', abstain: true, estimate: null }],
    });
    // Each request differs, because an unchanged one is never decided again.
    const evaluate = attempt => board.evaluateStaffing(run.runId, {
      requester: 'm1', config: 'builder', reason: 'independent', piece: 'P2', handoff: 'build b',
      estimate: {
        basis: { kind: 'comparable', evidence: `similar module took 8m, request ${attempt}` },
        work: [{ piece: 'P1', ms: 480_000 }, { piece: 'P2', ms: 480_000 }],
        startupMs: 60_000, briefingMs: 30_000, integrationMs: 30_000, verificationMs: 0,
        exclusive: [], output: 'b.js', stop: 'tests pass',
      },
    });
    for (const [attempt, memberId] of [[1, 'm3'], [2, 'm4'], [3, 'm5']]) {
      expect(evaluate(attempt)).toMatchObject({ action: 'recruit', memberId });
      board.startFailed(run.runId, memberId, 'disk full');
    }
    expect(evaluate(4)).toMatchObject({ action: 'keep', code: 'total_limit' });
    // What counts as started in the round is not changed by how a start ended.
    expect(board.startedIn(run.runId)).toBe(5);
  });

  it('gives no turn to a member whose worktree is still to be made, and counts it for the open work', () => {
    const member = (id, status) => ({ id, status, config: { provider: 'claude' } });
    const ask = (members, running) => turnsToGive({
      members, running: new Set(running), pieces: [workPiece('P1', ['a.js'], 'claimed', 'm1'), workPiece('P2', ['b.js']), workPiece('P3', ['c.js'])],
      sharedPaths: [], unread: new Set(['m3']), asking: new Set(), uncovered: 0, resting: new Set(),
    });
    // m3 waits for its turn to be prepared, also when a message or a piece waits for it.
    expect(ask([member('m1', 'working'), member('m2', 'preparing'), member('m3', 'preparing')], ['m1', 'm2'])).toEqual([]);
    // Two pieces are open and m3 will take one, so one of the two idle members is enough.
    expect(ask([member('m1', 'working'), member('m3', 'preparing'), member('m4', 'idle'), member('m5', 'idle')], ['m1'])).toEqual(['m4']);
  });

  it('counts a stopped turn up to its end, and leaves out one whose end nobody saw', () => {
    let at = Date.parse('2026-01-01T00:00:00.000Z');
    const since = at;
    const later = minutes => { at += minutes * 60_000; };
    run = scriptedRun({ now: () => new Date(at) });
    const { board, db, runId } = run;
    const active = () => activeTurnMs(db, runId, 1, 'm1', since, at) / 60_000;
    const stopped = { outcome: 'stopped', exitCode: null, conversationId: null, tokens: null, costUsd: null, totals: { tokens: false, cost: false } };
    const first = board.startTurn(runId, 'm1');
    later(10);
    board.endTurn(runId, 'm1', first, stopped);
    expect(active()).toBe(10);
    // The crew was killed: this turn is closed by the next start, hours after its work ended.
    board.startTurn(runId, 'm1');
    later(300);
    board.endUnfinishedTurns(runId);
    expect(active()).toBe(10);
    const last = board.startTurn(runId, 'm1');
    later(3);
    board.endTurn(runId, 'm1', last, { ...stopped, outcome: 'ok', exitCode: 0 });
    expect(active()).toBe(13);
  });
});
