/** Who members may add, wake and retire, and what `crew status` shows of them (Spec §13), on the board. */
import { afterEach, describe, expect, it } from 'vitest';
import { dump, planned, scriptedRun } from '../test-support/board.js';

let run;
afterEach(() => { run.close(); });

const config = { config: 'builder', reason: 'two pieces can be built apart', handoff: 'Take the check.' };
/** A self-staffed run with its members, split into two pieces. */
function crew({ members = 1, limits = { active: 3, total: 4, minutes: 60 }, split = true, ...more } = {}) {
  run = scriptedRun({ members, limits, staffing: 'self', ...more });
  if (split) run.split([planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])]);
  return run;
}
const members = () => run.board.read(run.runId).members;
const messagesFor = id => run.db.prepare('SELECT from_member, body FROM messages WHERE to_member = ? ORDER BY id').all(id);
const recruit = (who = 'm1', more = {}) => run.board.recruit(run.as(who), { ...config, ...more });
const refused = (work, message) => {
  const before = dump(run.db);
  expect(work).toThrow(message);
  expect(dump(run.db)).toEqual(before);
};

describe('recruit', () => {
  it('adds a member that is still to be prepared, with why, by whom, and the handoff as its first message', () => {
    crew();
    expect(recruit('m1', { piece: 'P2' })).toEqual({ recruited: 'm2' });
    expect(members()[1]).toMatchObject({
      id: 'm2', status: 'preparing', recruited_by: 'm1', recruit_reason: config.reason, config: expect.objectContaining({ name: 'builder' }),
      worktree: expect.stringMatching(/worktrees\/[0-9a-f]{8}\/m2$/),
    });
    expect(messagesFor('m2')).toEqual([{ from_member: 'm1', body: 'Suggested piece: P2\nTake the check.' }]);
  });

  it('keeps a long handoff whole, in messages the newcomer gets in order', () => {
    crew();
    const handoff = `${'a'.repeat(2500)}${'b'.repeat(1500)}`;
    recruit('m1', { handoff });
    const bodies = messagesFor('m2').map(message => message.body);
    expect(bodies.every(body => body.length <= 2000)).toBe(true);
    expect(bodies.join('')).toBe(handoff);
    expect(run.board.messagesFor(run.runId, 'm2')).toHaveLength(bodies.length);
  });

  it('is refused at limits.active', () => {
    crew({ members: 2, limits: { active: 2, total: 4, minutes: 60 } });
    refused(() => recruit(), /2 members are active/);
  });

  it('is refused at limits.total, retired members counted', () => {
    crew({ members: 2, limits: { active: 2, total: 2, minutes: 60 } });
    run.board.retire(run.as('m1'), { id: 'm2', reason: 'no work for it' });
    refused(() => recruit(), /2 members were started in this round/);
  });

  it('is refused when no piece is open, the split piece not counted', () => {
    crew({ split: false });
    refused(() => recruit(), /no piece is open/);
  });

  it('is refused for a configuration the profile lacks, and for a piece that is not open', () => {
    crew();
    refused(() => recruit('m1', { config: 'nobody' }), /no configuration nobody.*builder/);
    refused(() => recruit('m1', { piece: 'P9' }), /P9/);
    run.board.claim(run.as('m1'), { id: 'P1' });
    refused(() => recruit('m1', { piece: 'P1' }), /P1 is claimed/);
  });

  it('counts from the start in a new round', () => {
    crew({ members: 1, limits: { active: 2, total: 2, minutes: 60 } });
    recruit();
    run.board.retire(run.as('m1'), { id: 'm2', reason: 'no work for it' });
    expect(run.board.startedIn(run.runId)).toBe(2);
  });
});

describe('wake', () => {
  it('sends a message to a waiting member', () => {
    crew({ members: 2 });
    run.board.wait(run.as('m2'));
    expect(run.board.wake(run.as('m1'), { id: 'm2', text: 'The schema is in.' })).toEqual({ woken: 'm2' });
    expect(messagesFor('m2')).toEqual([{ from_member: 'm1', body: 'The schema is in.' }]);
    expect(run.board.unread(run.runId).has('m2')).toBe(true);
  });

  it('is refused for a member that is not waiting, oneself, and one that is not there', () => {
    crew({ members: 2 });
    refused(() => run.board.wake(run.as('m1'), { id: 'm2', text: 'x' }), /not waiting.*crew say/);
    refused(() => run.board.wake(run.as('m1'), { id: 'm1', text: 'x' }), /yourself/);
    refused(() => run.board.wake(run.as('m1'), { id: 'm7', text: 'x' }), /no member m7/);
  });
});

describe('retire', () => {
  it('without an id retires oneself: the piece is given back, the token ends and the notes stay', () => {
    crew({ members: 2 });
    run.board.claim(run.as('m2'), { id: 'P1' });
    run.board.noteAdd(run.as('m2'), { kind: 'fact', body: 'Two fields', paths: [] });

    expect(run.board.retire(run.as('m2'), { reason: 'my part is done' })).toEqual({ retired: 'm2', released: 'P1' });

    expect(members()[1].status).toBe('retired');
    expect(run.board.read(run.runId).pieces.find(piece => piece.id === 'P1')).toMatchObject({ status: 'open', claimed_by: null, releases: 1 });
    expect(run.board.memberOfToken(run.runId, run.members[1].token)).toBeNull();
    expect(run.board.notes(run.runId)).toHaveLength(1);
    expect(run.board.keptAs(run.runId, 'm2')).toBe('P1');
  });

  it('retires another that holds no piece, and not one that holds a piece', () => {
    crew({ members: 3 });
    run.board.claim(run.as('m3'), { id: 'P1' });
    refused(() => run.board.retire(run.as('m1'), { id: 'm3', reason: 'x' }), /m3 holds P1/);
    expect(run.board.retire(run.as('m1'), { id: 'm2', reason: 'x' })).toEqual({ retired: 'm2', released: null });
    expect(run.board.keptAs(run.runId, 'm2')).toBe('m2');
    refused(() => run.board.retire(run.as('m1'), { id: 'm2', reason: 'x' }), /no member m2/);
  });

  it('is refused for the last active member, one still being prepared not counted', () => {
    crew();
    refused(() => run.board.retire(run.as('m1'), { reason: 'x' }), /last active member/);
    recruit();
    refused(() => run.board.retire(run.as('m1'), { reason: 'x' }), /last active member/);
    // The one that is still being prepared can go.
    expect(run.board.retire(run.as('m1'), { id: 'm2', reason: 'x' }).retired).toBe('m2');
  });

  it('is refused while the piece is being merged', () => {
    crew({ members: 2 });
    run.board.claim(run.as('m2'), { id: 'P1' });
    run.board.beginFinish(run.as('m2'));
    refused(() => run.board.retire(run.as('m2'), { reason: 'x' }), /being merged/);
  });

  it('stays retired when the turn it was called in ends', () => {
    crew({ members: 2 });
    const number = run.board.startTurn(run.runId, 'm2');
    run.board.retire(run.as('m2'), { reason: 'done' });
    run.board.endTurn(run.runId, 'm2', number, { outcome: 'ok', exitCode: 0, tokens: null, costUsd: null, conversationId: null, totals: { tokens: false, cost: false } });
    expect(members()[1].status).toBe('retired');
  });

  it.each(['retired', 'failed'])('starts no turn for a member that is %s, which would bring it back', status => {
    crew({ members: 2 });
    run.board.endMember(run.runId, 'm2', status);
    refused(() => run.board.startTurn(run.runId, 'm2'), new RegExp(`startTurn: m2 is ${status}`));
  });
});

describe('under fixed staffing', () => {
  it.each([
    ['recruit', () => recruit()],
    ['wake', () => run.board.wake(run.as('m1'), { id: 'm2', text: 'x' })],
    ['retire', () => run.board.retire(run.as('m2'), { reason: 'x' })],
  ])('%s is refused with that reason', (_, call) => {
    crew({ members: 2, staffing: 'fixed' });
    refused(call, /fixed staffing/);
  });
});

describe('crew status', () => {
  it('shows each member’s piece, its last turn and how long it has waited', () => {
    let at = Date.parse('2030-01-01T00:00:00.000Z');
    crew({ members: 2, now: () => new Date(at) });
    run.board.claim(run.as('m1'), { id: 'P1' });
    const number = run.board.startTurn(run.runId, 'm2');
    at += 60_000;
    run.board.endTurn(run.runId, 'm2', number, { outcome: 'ok', exitCode: 0, tokens: null, costUsd: null, conversationId: null, totals: { tokens: false, cost: false } });
    run.board.setStatus(run.runId, 'm2', 'waiting');
    at += 90_000;

    const [first, second] = run.board.status(run.as('m1')).members;

    expect(first).toMatchObject({ id: 'm1', piece: 'P1', last_turn: null, waiting_seconds: null });
    expect(second).toMatchObject({
      id: 'm2', piece: null, waiting_seconds: 90,
      last_turn: { number: 1, outcome: 'ok', started_at: '2030-01-01T00:00:00.000Z', ended_at: '2030-01-01T00:01:00.000Z' },
    });
  });
});

describe('failed members that try again', () => {
  it('are no more than limits.active allows', () => {
    crew({ members: 3, limits: { active: 2, total: 4, minutes: 60 } });
    for (const id of ['m1', 'm2', 'm3']) run.board.endMember(run.runId, id, 'failed');
    run.board.revive(run.runId, ['m1', 'm2', 'm3']);
    expect(members().map(member => member.status)).toEqual(['idle', 'idle', 'failed']);
  });
});
