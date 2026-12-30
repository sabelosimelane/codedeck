/** A crew whose members decide who is needed (Spec §13, §15 28 and 29), with scripted agents. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServices } from '../src/services/stack.js';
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

describe('a member retired by another while its next turn is prepared', () => {
  it('gets no such turn, stays retired and claims nothing more', async () => {
    at = project({ mode: 'stepwise', staffing: 'self', plan: `${PHASE_1}- [ ] Lock the account\n`, limits: { active: 2, total: 3 } });
    const [between, said] = ['between', 'said'].map(name => path.join(at.folder.root, name));
    // m1 splits in its first turn, recruits m2 and builds P1 in its second, and is held while its third is prepared.
    at.beforeTurns(`case "$PWD" in
*/m1) crew recruit --config builder --reason r --handoff h >/dev/null 2>&1;;
*/m2) while [ ! -f "${between}" ]; do sleep 0.05; done; [ -f "${said}" ] || { crew retire m1 --reason r >"${said}.part" 2>&1; mv "${said}.part" "${said}"; };;
esac`);
    const services = createServices({ home: at.home });
    const secondTurnOver = () => at.rows('turns').some(turn => turn.member_id === 'm1' && turn.number === 2 && turn.ended_at !== null);
    const env = async (worktree, options) => {
      if (path.basename(worktree) === 'm1' && secondTurnOver()) {
        writeFileSync(between, '');
        await vi.waitFor(() => expect(existsSync(said)).toBe(true), { timeout: 30_000, interval: 25 });
      }
      return services.env(worktree, options);
    };

    expect(await build(await at.crew({ services: { ...services, env } }))).toEqual({ status: 'complete' });

    expect(readFileSync(said, 'utf8')).toContain('"retired": "m1"');
    expect(at.rows('turns').filter(turn => turn.member_id === 'm1')).toHaveLength(2);
    expect(members().map(member => [member.id, member.status])).toEqual([['m1', 'retired'], ['m2', expect.stringMatching(/idle|waiting/)]]);
    expect(at.rows('events').filter(event => event.kind === 'claim').map(event => [event.actor, event.subject])).toEqual([['m1', 'P0'], ['m1', 'P1'], ['m2', 'P2'], ['m2', 'P3']]);
    expect(existsSync(members()[0].worktree)).toBe(false);
  }, 120_000);
});

describe('a member retired by another while its first turn is prepared', () => {
  it('gets no turn, and the crew goes on without it', async () => {
    at = project({ mode: 'stepwise', staffing: 'self', plan: `${PHASE_1}- [ ] Lock the account\n`, limits: { active: 2, total: 2 } });
    const [between, said] = ['between', 'said'].map(name => path.join(at.folder.root, name));
    // m1 recruits m2 once, and retires it while the first turn of m2 is held in preparation.
    at.beforeTurns(`case "$PWD" in
*/m1) [ -f "${said}" ] || { crew recruit --config builder --reason r --handoff h >/dev/null 2>&1 && {
  n=0; while [ ! -f "${between}" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done
  crew retire m2 --reason r >"${said}.part" 2>&1; mv "${said}.part" "${said}"; }; };;
esac`);
    const services = createServices({ home: at.home });
    const env = async (worktree, options) => {
      if (path.basename(worktree) === 'm2' && at.rows('members').find(one => one.id === 'm2').status === 'idle' && !existsSync(between)) {
        writeFileSync(between, '');
        await vi.waitFor(() => expect(existsSync(said)).toBe(true), { timeout: 30_000, interval: 25 });
      }
      return services.env(worktree, options);
    };

    expect(await build(await at.crew({ services: { ...services, env } }))).toEqual({ status: 'complete' });

    expect(readFileSync(said, 'utf8')).toContain('"retired": "m2"');
    expect(at.rows('turns').filter(turn => turn.member_id === 'm2')).toEqual([]);
    expect(members().map(member => [member.id, member.status])).toEqual([['m1', expect.stringMatching(/idle|waiting/)], ['m2', 'retired']]);
    expect(at.rows('pieces').filter(piece => piece.kind === 'work').every(piece => piece.status === 'merged')).toBe(true);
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
