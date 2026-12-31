import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BRIEF, project, TWO_PHASES } from '../test-support/project.js';
import { git } from '../test-support/repo.js';
import { createServices } from '../src/services/stack.js';

let made;
afterEach(() => made?.remove());

/** The real services, with what was asked of them noted. */
function watched(home) {
  const real = createServices({ home });
  const calls = [];
  const noted = name => async (folder, options) => {
    calls.push(`${name} ${options?.identity?.member}`);
    return real[name](folder, options);
  };
  return { calls, services: { ...real, up: noted('up'), down: noted('down') } };
}

describe('services between rounds', () => {
  it.each(['pause', 'correction'])('withholds a stale report after a %s during teardown', async change => {
    made = project();
    const controller = new AbortController();
    const real = createServices({ home: made.home });
    const crew = await made.crew({ services: {
      ...real,
      async down(...args) {
        await real.down(...args);
        if (change === 'pause') controller.abort();
        else crew.post({ type: 'correction', text: 'Check the final change.' });
      },
    } });
    crew.post({ type: 'brief', brief: BRIEF });
    expect(await crew.advance(controller.signal)).toEqual({ status: 'complete' });
    expect(made.printed.join('\n')).not.toMatch(/Reporter summary|Complete\. The work/);
  }, 60_000);

  it('are taken down when a round is reported and up again, initialised, in the next', async () => {
    made = project({ plan: TWO_PHASES });
    const { calls, services } = watched(made.home);
    const crew = await made.crew({ services });
    crew.post({ type: 'brief', brief: BRIEF });

    expect(await crew.advance()).toEqual({ status: 'continue' });
    expect(calls).toEqual(['down m1']);
    calls.length = 0;
    crew.post({ type: 'brief', brief: BRIEF });
    await crew.advance();

    expect(calls).toEqual(['up m1', 'down m1']);
  }, 60_000);
});

describe('leaving', () => {
  it('after a reported round leaves no member worktree, ref or socket', async () => {
    made = project();
    const crew = await made.crew();
    crew.post({ type: 'brief', brief: BRIEF });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    const [member] = made.rows('members');

    await crew.leave();

    expect(existsSync(member.worktree)).toBe(false);
    expect(git(made.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew')).toBe('');
    expect(made.rows('crew_runs')[0].status).toBe('finished');
  }, 60_000);

  it('with a round that is not over keeps the member worktree and the run, for the next start', async () => {
    made = project({ mode: 'ask' });
    const crew = await made.crew();
    crew.post({ type: 'brief', brief: BRIEF });
    expect((await crew.advance()).status).toBe('needs_input');

    await crew.leave();

    expect(existsSync(made.rows('members')[0].worktree)).toBe(true);
    expect(made.rows('crew_runs')[0].status).toBe('asking');
  }, 60_000);
});

describe('at every start', () => {
  it('cleans the runs whose run worktree is gone', async () => {
    made = project({ mode: 'ask' });
    const first = await made.crew();
    first.post({ type: 'brief', brief: BRIEF });
    await first.advance();
    await first.close();
    const [member] = made.rows('members');
    git(made.main, 'worktree', 'remove', '--force', made.worktree);
    const other = path.join(made.folder.root, 'other');
    git(made.main, 'worktree', 'add', '-q', '--detach', other);
    writeFileSync(path.join(other, 'brief.md'), BRIEF);

    await made.crew({ worktree: other });

    expect(existsSync(member.worktree)).toBe(false);
    expect(made.printed.join('\n')).toMatch(/Cleaned up/);
  }, 60_000);

  it('a second program in a worktree a crew serves is refused', async () => {
    made = project({ mode: 'ask' });
    const first = await made.crew();
    first.post({ type: 'brief', brief: BRIEF });
    await first.advance();

    await expect(made.crew()).rejects.toThrow(/already running/);
  }, 60_000);
});

describe('a pause', () => {
  const marker = () => path.join(made.folder.root, 'started');
  /** Aborts once the command that writes the marker runs, and says how long the crew took to stop. */
  async function pausedDuring(crew) {
    const stop = new AbortController();
    crew.post({ type: 'brief', brief: BRIEF });
    const work = crew.advance(stop.signal);
    const outcome = work.then(() => 'went on', error => error.message);
    for (let waited = 0; !existsSync(marker()) && waited < 300; waited += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(marker())).toBe(true);
    const since = Date.now();
    stop.abort();
    expect(await outcome).not.toBe('went on');
    return Date.now() - since;
  }

  it('ends a check that a merge is running, and the piece goes back to its member', async () => {
    made = project();
    writeFileSync(path.join(made.worktree, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: [`touch '${path.join(made.folder.root, 'started')}'; sleep 40`] } }));
    const crew = await made.crew();

    expect(await pausedDuring(crew)).toBeLessThan(15_000);

    expect(made.rows('crew_runs')[0].status).toBe('paused');
    expect(made.rows('pieces').find(piece => piece.id === 'P1').status).toBe('claimed');
    expect(made.rows('events').filter(event => event.kind === 'check_failed')).toEqual([]);
  }, 90_000);

  it('ends a setup command, and leaves no member worktree', async () => {
    made = project();
    writeFileSync(path.join(made.worktree, 'crew.json'), JSON.stringify({ version: 1, setup: [`touch '${path.join(made.folder.root, 'started')}'; sleep 40`], checks: { piece: ['true'] } }));
    const crew = await made.crew();

    expect(await pausedDuring(crew)).toBeLessThan(15_000);

    expect(existsSync(path.join(made.home, 'worktrees')) ? readdirSync(path.join(made.home, 'worktrees'), { recursive: true }).filter(name => String(name).endsWith('m1')) : []).toEqual([]);
    expect(made.rows('crew_runs')[0].status).toBe('finished');
  }, 90_000);
});
