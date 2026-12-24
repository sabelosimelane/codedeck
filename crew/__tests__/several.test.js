/** Several members in one phase (Spec §9.4 to §9.7, §10.5, §11.4, §15 18 to 21), with scripted agents. */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/board/db.js';
import { statsOf } from '../src/report.js';
import { PHASE_1, project, TWO_PHASES } from '../test-support/project.js';
import { git } from '../test-support/repo.js';

let at;
afterEach(async () => { await at?.remove(); at = null; });

const stats = () => {
  const db = openDatabase(path.join(at.home, 'crew.db'));
  try {
    return statsOf(db, at.rows('crew_runs')[0].id);
  } finally {
    db.close();
  }
};
const build = async (crew, brief = 'Read docs/todo.md and build its next phase.\n') => {
  crew.post({ type: 'brief', brief });
  return crew.advance();
};
const answer = async (crew, text) => {
  crew.post({ type: 'answer', text });
  return crew.advance();
};
const members = () => at.rows('members').filter(member => member.id !== 'reporter');
const merged = () => at.rows('pieces').filter(piece => piece.kind === 'work' && piece.status === 'merged');

describe('two pieces at once', () => {
  it('builds them in two members at the same time, and both arrive with their tasks ticked', async () => {
    at = project({ mode: 'pair', count: 3 });
    const head = git(at.worktree, 'rev-parse', 'HEAD');

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    // Three may be active, but there are only two pieces.
    expect(members().map(member => member.id)).toEqual(['m1', 'm2']);
    expect(merged()).toHaveLength(2);
    expect(stats().mostAtOnce).toBe(2);
    expect(at.read('docs/todo.md')).toBe(PHASE_1.replaceAll('[ ]', '[x]'));
    expect(at.read('src/T1/P1.txt')).toBe('P1\n');
    expect(at.read('src/T2/P2.txt')).toBe('P2\n');
    expect(git(at.worktree, 'rev-parse', 'HEAD')).toBe(head);
  }, 120_000);

  it('keeps to one member when the profile allows one', async () => {
    at = project({ count: 3, limits: { active: 1, total: 3 } });
    expect(await build(await at.crew())).toEqual({ status: 'complete' });
    expect(members()).toHaveLength(1);
  }, 120_000);

  it('has a conflict settled by the second member in its own worktree', async () => {
    at = project({ mode: 'clash', count: 2, sharedPaths: ['shared.txt'] });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    expect(at.refusals()).toEqual([expect.objectContaining({ conflicts: ['shared.txt'] })]);
    expect(at.read('shared.txt')).toBe('P1\nP2\n');
    expect(merged()).toHaveLength(2);
    expect(stats().conflictedUpdates).toBe(1);
  }, 120_000);

  it('keeps a change the owner makes in the run worktree during the work', async () => {
    at = project({ mode: 'owner-edit', count: 2 });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    expect(at.read('by-owner.txt')).toBe('kept\n');
    expect(merged()).toHaveLength(2);
    expect(at.rows('events').map(event => event.kind)).toContain('outside_change');
  }, 120_000);

  it('asks the owner when the final check keeps failing', async () => {
    at = project({ mode: 'pair', count: 2, checks: { piece: ['true'], final: ['echo still broken; false'] } });

    const outcome = await build(await at.crew());

    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/after 3 repairs[\s\S]*still broken/) }] });
    expect(at.rows('pieces').filter(piece => piece.kind === 'repair')).toHaveLength(3);
  }, 120_000);
});

describe('released, stuck and failed', () => {
  it('releases a piece after turnsPerPiece turns, and asks the owner at the third release', async () => {
    at = project({ mode: 'hold', limits: { turnsPerPiece: 1 } });

    const outcome = await build(await at.crew());

    // The split is the first piece a member holds and does not finish: it is added in one turn, so it passes.
    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/P1 .*released 3 times.*not finished after 1 turn/) }] });
    expect(at.rows('pieces').find(piece => piece.id === 'P1')).toMatchObject({ status: 'stuck', releases: 3 });
  }, 120_000);

  it('fails a member after two failed turns, releases its piece and goes on with the others', async () => {
    at = project({ mode: 'break-first', count: 2 });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    expect(members().map(member => [member.id, member.status])).toEqual([['m1', 'failed'], ['m2', expect.stringMatching(/idle|waiting/)]]);
    expect(at.rows('turns').filter(turn => turn.member_id === 'm1' && turn.outcome === 'failed')).toHaveLength(2);
    expect(merged()).toHaveLength(2);
  }, 120_000);

  it('lets the failed members try again once the owner has answered', async () => {
    at = project({ mode: 'garbage' });
    const crew = await at.crew();
    expect((await build(crew)).status).toBe('needs_input');

    at.env.STANDIN_MODE = 'build';
    expect(await answer(crew, 'The CLI was signed out; it is signed in now.')).toEqual({ status: 'complete' });
    expect(members()).toEqual([expect.objectContaining({ id: 'm1', failed_turns: 0 })]);
  }, 120_000);

  it('waits for a usage limit to pass, and counts the turn against nobody', async () => {
    at = project({ mode: 'limit' });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    const turns = at.rows('turns').filter(turn => turn.member_id === 'm1');
    const limitedAt = turns.findIndex(turn => turn.outcome === 'usage_limit');
    expect(limitedAt).toBeGreaterThanOrEqual(0);
    // The reset is named in whole seconds, 2 ahead.
    expect(Date.parse(turns[limitedAt + 1].started_at) - Date.parse(turns[limitedAt].ended_at)).toBeGreaterThan(900);
    expect(members()[0].failed_turns).toBe(0);
  }, 120_000);

  it('waits 30 minutes, or what it was told, when the CLI names no time', async () => {
    at = project({ mode: 'limit-untimed' });
    expect(await build(await at.crew({ usageRestMs: 1500 }))).toEqual({ status: 'complete' });
    const turns = at.rows('turns').filter(turn => turn.member_id === 'm1');
    const limitedAt = turns.findIndex(turn => turn.outcome === 'usage_limit');
    expect(Date.parse(turns[limitedAt + 1].started_at) - Date.parse(turns[limitedAt].ended_at)).toBeGreaterThan(1400);
  }, 120_000);

  it('goes on with the others while one member waits for its limit', async () => {
    at = project({ mode: 'limit-long', count: 2 });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    expect(merged()).toHaveLength(2);
    expect(at.rows('turns').filter(turn => turn.member_id === 'm1').at(-1).outcome).toBe('usage_limit');
  }, 60_000);

  it('ends the waiting when the crew is interrupted', async () => {
    at = project({ mode: 'limit-long' });
    const crew = await at.crew();
    const stop = new AbortController();
    crew.post({ type: 'brief', brief: 'Read docs/todo.md and build its next phase.\n' });
    const advancing = crew.advance(stop.signal);
    const timer = setInterval(() => {
      if (existsSync(`${at.env.STANDIN_LOG}.limited`)) setTimeout(() => stop.abort(), 1000);
    }, 100);
    await expect(advancing).rejects.toThrow(/interrupted/);
    clearInterval(timer);
    expect(at.rows('crew_runs')[0].status).toBe('paused');
  }, 60_000);
});

describe('no member left to move', () => {
  it('wakes one twice, then asks the owner, and goes on after the answer', async () => {
    at = project({ mode: 'lazy' });
    const crew = await at.crew();

    const outcome = await build(crew);

    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/nothing changed/i) }] });
    expect(at.rows('turns')).toHaveLength(2);
    at.env.STANDIN_MODE = 'build';
    expect(await answer(crew, 'Claim the split piece.')).toEqual({ status: 'complete' });
  }, 120_000);
});

describe('nothing claimable and nobody holding a piece', () => {
  it('wakes a member twice, saying so, then asks the owner', async () => {
    at = project({ mode: 'orphan', plan: '## Phase 1: Login\n- [ ] Add the form\n' });

    const outcome = await build(await at.crew());

    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/nothing changed/i) }] });
    expect(at.rows('turns')).toHaveLength(3);
    expect(at.turns().slice(1).map(turn => turn.prompt)).toEqual([
      expect.stringContaining('none can be claimed'), expect.stringContaining('none can be claimed'),
    ]);
  }, 120_000);
});

describe('a limit reached while members are at work', () => {
  it('lets the turns in progress finish, starts no more, then asks', async () => {
    at = project({
      mode: 'overrun', count: 2, limits: { tokens: 100_000 }, plan: `${PHASE_1}- [ ] Lock the account\n`,
    });
    at.env.STANDIN_TOKENS = '100000';

    const outcome = await build(await at.crew());

    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/limit of 100000 tokens/) }] });
    expect(at.rows('turns').map(turn => [turn.member_id, turn.outcome])).toEqual([['m1', 'ok'], ['m2', 'ok']]);
    expect(merged()).toHaveLength(2);
  }, 120_000);
});

describe('time and token limits', () => {
  /** A clock that moves six minutes with every turn an agent takes, so that each turn lasts six. */
  const clock = () => () => new Date(Date.parse('2030-01-01T00:00:00.000Z') + at.turns().length * 6 * 60_000);

  it.each([
    ['minutes', { limits: { minutes: 10 } }, () => ({ now: clock() }), /limit of 10 minutes/, /limit of 20 minutes/],
    ['tokens', { limits: { tokens: 100_000 } }, () => ({}), /limit of 100000 tokens/, /limit of 200000 tokens/],
  ])('asks when the limit of %s is reached, and grants the same again for a yes', async (name, more, options, first, second) => {
    at = project({ mode: 'stepwise', plan: TWO_PHASES.replace('- [ ] Check the password\n', '- [ ] Check the password\n- [ ] Lock the account\n- [ ] Log it\n'), ...more });
    if (name === 'tokens') at.env.STANDIN_TOKENS = '60000';
    const crew = await at.crew(options());

    let outcome = await build(crew);
    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(first), recommended: 'yes' }] });
    const taken = at.rows('turns').length;
    expect(taken).toBe(2);

    // Anything but a yes leaves the limit where it is.
    outcome = await answer(crew, 'Not now.');
    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(first) }] });
    expect(at.rows('turns')).toHaveLength(taken);

    outcome = await answer(crew, '1. yes');
    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(second) }] });
    expect(at.rows('turns')).toHaveLength(taken + 2);

    expect(await answer(crew, 'yes')).toEqual({ status: 'continue' });
    expect(merged()).toHaveLength(4);
  }, 120_000);

  /** Every turn takes eleven minutes, so that the first one passes a limit of ten. */
  const slow = () => new Date(Date.parse('2030-01-01T00:00:00.000Z') + at.turns().length * 11 * 60_000);

  it('are granted by the recommendation CodeDeck accepts for the owner', async () => {
    at = project({ mode: 'stepwise', limits: { minutes: 10 } });
    const crew = await at.crew({ now: slow });
    expect((await build(crew)).questions[0].question).toMatch(/^The limit of 10 minutes/);
    expect((await answer(crew, 'Proceed with your recommendations.')).questions[0].question).toMatch(/^The limit of 20 minutes/);
  }, 120_000);

  it('are not granted by a yes to a member whose question reads like theirs', async () => {
    at = project({ mode: 'ask', limits: { minutes: 10 } });
    at.env.STANDIN_QUESTION = 'The limit of 10 minutes of work has been reached. Shall the test wait longer?';
    const crew = await at.crew({ now: slow });
    expect((await build(crew)).questions[0].question).toBe(at.env.STANDIN_QUESTION);
    expect((await answer(crew, 'yes')).questions[0].question).toMatch(/^The limit of 10 minutes of work has been reached. Grant the same again/);
  }, 120_000);
});
