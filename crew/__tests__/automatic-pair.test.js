import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServices } from '../src/services/stack.js';
import { BRIEF, project } from '../test-support/project.js';

let at;
afterEach(async () => { await at?.remove(); at = null; });

function single(options = {}) {
  at = project({ count: 2, mode: 'stepwise', plan: '## Phase 1: Form\n- [ ] Add one input\n', ...options });
  writeFileSync(path.join(at.worktree, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  delete at.env.TMUX_PANE;
}

async function build() {
  const crew = await at.crew({ autoChecks: true });
  crew.post({ type: 'brief', brief: BRIEF });
  expect(await crew.advance()).toEqual({ status: 'complete' });
}

function pairedTurns() {
  const turns = at.rows('turns').filter(turn => turn.outcome === 'ok');
  const builders = turns.filter(turn => turn.member_id === 'm1');
  const reviews = turns.filter(turn => turn.member_id === 'm2');
  expect(reviews.length).toBeGreaterThan(0);
  for (const builder of builders) {
    expect(reviews.some(turn => turn.started_at < builder.ended_at && builder.started_at < turn.ended_at)).toBe(true);
  }
  expect(at.rows('members').filter(member => member.id !== 'reporter')).toHaveLength(2);
  expect(new Set(at.turns().filter(turn => turn.member !== 'reporter').map(turn => turn.cwd)).size).toBe(2);
  expect(at.rows('messages')).toContainEqual(expect.objectContaining({ from_member: 'm2', to_member: 'm1', body: 'Check the empty input.' }));
  expect(at.refusals()).toHaveLength(reviews.length);
  for (const refusal of at.refusals()) expect(refusal).toMatch(/read-only review/);
  expect(at.read('src/T1/P1.txt')).toBe('P1\n');
}

describe('automatic development pairs', () => {
  it.each(['fixed', 'self'])('gives a concurrent read-only review at split and during one build (%s)', async staffing => {
    single({ staffing });
    await build();
    pairedTurns();
    const reviews = at.turns().filter(turn => turn.member === 'm2');
    expect(reviews.map(turn => turn.prompt.split('\n')[0])).toEqual([
      'Read-only review of P0 for m1.', 'Read-only review of P1 for m1.',
    ]);
    const [split, buildTurn] = at.turns().filter(turn => turn.member === 'm1');
    for (const turn of [split, buildTurn]) {
      expect(turn.prompt).toMatch(/Read `crew inbox`.*review.*before.*finish/);
    }
  }, 60_000);

  it('keeps the reviewer on a long build through distinct snapshots, then releases it', async () => {
    single({ mode: 'follow-edits' });
    await build();
    const feedback = at.rows('messages').filter(message => message.from_member === 'm2').map(message => message.body);
    expect(feedback).toContain('Read both edits and saw the build finish.');
    expect(at.refusals().some(reason => reason.includes('Only a reviewer'))).toBe(true);
    expect(at.turns().find(one => one.member === 'm2').prompt).toContain('crew review');
    expect(at.read('src/T1/P1.txt')).toBe('P1\n');
  }, 60_000);

  it('adds a concurrent reviewer when resuming a single held piece with uncommitted work', async () => {
    single({ mode: 'hang' });
    const original = await at.crew();
    const stop = new AbortController();
    original.post({ type: 'brief', brief: BRIEF });
    const work = original.advance(stop.signal).catch(error => error.message);
    const hung = at.env.STANDIN_LOG + '.hung';
    for (let i = 0; !existsSync(hung) && i < 200; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
    stop.abort();
    expect(await work).toMatch(/interrupted/);
    expect(existsSync(hung)).toBe(true);
    await original.leave();
    await original.close();
    expect(at.rows('pieces').find(piece => piece.id === 'P1').claimed_by).toBe('m1');
    await build();
    pairedTurns();
    expect(at.turns().find(turn => turn.member === 'm2').prompt).toMatch(/^Read-only review of P1 for m1/);
    expect(at.read('src/T1/half.txt')).toBe('half done\n');
  }, 60_000);

  it.each([{ count: 1 }, { limits: { active: 1 } }])('rejects a profile without room for two before any work (%o)', async options => {
    single(options);
    await expect(at.crew({ autoChecks: true })).rejects.toThrow(/standard.*at least two/i);
    expect(at.turns()).toEqual([]);
  });

  it('stops if the reviewer edits its copy before those edits can enter a later build', async () => {
    single({ mode: 'review-edit' });
    const crew = await at.crew({ autoChecks: true });
    crew.post({ type: 'brief', brief: BRIEF });
    await expect(crew.advance()).rejects.toThrow(/m2.*read-only review.*changed/);
    expect(existsSync(path.join(at.worktree, 'stray.txt'))).toBe(false);
  }, 60_000);

  it('identifies a failed partner and waits for both members before retrying', async () => {
    single();
    const service = createServices({ home: at.home });
    let failed = false;
    const crew = await at.crew({ autoChecks: true, services: {
      ...service, async start(folder, options) {
        if (options.identity.member === 'm2' && !failed) {
          failed = true;
          throw new Error('setup interrupted');
        }
        return service.start(folder, options);
      },
    } });
    crew.post({ type: 'brief', brief: BRIEF });
    const result = await crew.advance();
    expect(result.status).toBe('needs_input');
    expect(result.questions[0].question).toMatch(/^Automatic development requires two available members.*m2.*setup interrupted/);
    expect(at.turns()).toEqual([]);
    crew.post({ type: 'answer', text: 'Retry' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    pairedTurns();
  }, 60_000);
});
