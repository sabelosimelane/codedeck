/** A crew whose members decide who is needed (Spec §13, §15 28 and 29), with scripted agents. */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PHASE_1, project } from '../test-support/project.js';
import { git } from '../test-support/repo.js';

let at;
afterEach(async () => { await at?.remove(); at = null; });

const FOUR = `${PHASE_1}- [ ] Lock the account\n- [ ] Log it\n`;
const build = async crew => {
  crew.post({ type: 'brief', brief: 'Read docs/todo.md and build its next phase.\n' });
  return crew.advance();
};
const members = () => at.rows('members').filter(member => member.id !== 'reporter');

describe('growth to the limit and retirement in mid-run', () => {
  it('recruits up to the limits, refuses beyond them, and keeps a retired member’s uncommitted work', async () => {
    at = project({ mode: 'grow', staffing: 'self', plan: FOUR, limits: { active: 2, total: 3 } });

    expect(await build(await at.crew())).toEqual({ status: 'complete' });

    expect(members().map(member => [member.id, member.status, member.recruited_by])).toEqual([
      ['m1', expect.stringMatching(/idle|waiting/), null], ['m2', 'retired', 'm1'], ['m3', 'retired', 'm1'],
    ]);
    expect(at.refusals()).toEqual([expect.stringMatching(/2 members are active/), expect.stringMatching(/3 members were started/)]);
    const second = at.turns().find(turn => turn.member === 'm2');
    expect(second.prompt).toContain('Take any open piece.');
    expect(second.prompt).toContain('crew recruit --config');
    // Its worktree is gone, and what it had not committed is kept.
    expect(existsSync(members()[1].worktree)).toBe(false);
    expect(existsSync(members()[2].worktree)).toBe(false);
    const kept = git(at.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew/').split('\n').filter(ref => ref.includes('/kept/'));
    expect(kept).toHaveLength(1);
    expect(git(at.main, 'show', `${kept[0]}:half.txt`)).toBe('half done');
    expect(at.rows('pieces').filter(piece => piece.kind === 'work').map(piece => piece.status)).toEqual(Array(4).fill('merged'));
    expect(existsSync(path.join(at.worktree, 'half.txt'))).toBe(false);
  }, 120_000);
});

describe('every member gone', () => {
  it('starts one of the first configuration while the limits allow, then asks, and never waits for ever', async () => {
    at = project({ mode: 'garbage', staffing: 'self', limits: { active: 1, total: 2 } });
    const crew = await at.crew();

    const outcome = await build(crew);

    expect(outcome).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/All members have failed/) }] });
    expect(members().map(member => [member.id, member.status, member.config.name])).toEqual([['m1', 'failed', 'builder'], ['m2', 'failed', 'builder']]);
    at.env.STANDIN_MODE = 'build';
    crew.post({ type: 'answer', text: 'The CLI is signed in now.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
  }, 120_000);
});
