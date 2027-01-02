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
  const partners = turns.filter(turn => turn.member_id === 'm2');
  expect(builders.some(builder => partners.some(turn =>
    turn.started_at < builder.ended_at && builder.started_at < turn.ended_at))).toBe(true);
  const claims = at.rows('events').filter(event => event.kind === 'claim' && ['P1', 'P2'].includes(event.subject));
  expect(new Set(claims.map(event => event.actor))).toEqual(new Set(['m1', 'm2']));
  expect(new Set(at.turns().filter(turn => turn.member !== 'reporter').map(turn => turn.cwd)).size).toBe(2);
  for (const turn of at.turns()) expect(turn.prompt).not.toMatch(/Read-only review|crew review/);
  expect(at.read('src/T1/P1.txt')).toBe('P1\n');
  expect(at.read('src/second/P2.txt')).toBe('P2\n');
}

describe('automatic development pairs', () => {
  it.each(['fixed', 'self'])('assigns distinct parallel coding work even for a single unit (%s)', async staffing => {
    single({ staffing, mode: 'paired-build' });
    await build();
    pairedTurns();
    const prompt = at.turns()[0].prompt;
    expect(prompt).toMatch(/two independent development pieces/);
    expect(prompt).not.toContain('One piece is a valid split');
    expect(at.refusals()).toContainEqual(expect.stringMatching(/two independent development pieces/));
    expect(at.refusals()).toContainEqual(expect.stringMatching(/no files changed/));
  }, 60_000);

  it('automatically dispatches three independent builds and waits for all three before integration', async () => {
    single({
      staffing: 'self', mode: 'dispatch', limits: { active: 6, total: 6 },
      plan: '## Phase 1: Chat\n- [ ] Build API\n- [ ] Build chat\n- [ ] Add button\n- [ ] Integrate chat\n',
    });
    await build();
    const events = at.rows('events');
    expect(events.some(event => event.kind === 'recruit')).toBe(false);
    const ready = ['P1', 'P2', 'P3'];
    const claims = events.filter(event => event.kind === 'claim' && ready.includes(event.subject));
    expect(new Set(claims.map(event => event.actor))).toEqual(new Set(['m1', 'm2', 'm3']));
    const merges = events.filter(event => event.kind === 'merged' && ready.includes(event.subject));
    expect(merges).toHaveLength(3);
    expect(Math.max(...claims.map(event => event.id))).toBeLessThan(Math.min(...merges.map(event => event.id)));
    const integration = events.find(event => event.kind === 'claim' && event.subject === 'P4');
    expect(integration.id).toBeGreaterThan(Math.max(...merges.map(event => event.id)));
    expect(at.read('src/T4/P4.txt')).toBe('P4\n');
  }, 60_000);

  it('develops a browser test before its merge dependency and resumes it only after integration', async () => {
    single({
      staffing: 'self', mode: 'merge-after', limits: { active: 3, total: 3 },
      plan: '## Phase 1: Piano\n- [ ] Playback\n- [ ] Controls\n- [ ] Integration\n- [ ] Browser test\n',
    });
    await build();
    const events = at.rows('events');
    const claims = events.filter(event => event.kind === 'claim' && ['P1', 'P2', 'P4'].includes(event.subject));
    const merged = id => events.find(event => event.kind === 'merged' && event.subject === id).id;
    expect(claims).toHaveLength(3);
    expect(new Set(claims.map(event => event.actor)).size).toBe(3);
    expect(Math.max(...claims.map(event => event.id))).toBeLessThan(Math.min(merged('P1'), merged('P2')));
    const integration = events.find(event => event.kind === 'claim' && event.subject === 'P3');
    expect(integration.id).toBeGreaterThan(Math.max(merged('P1'), merged('P2')));
    expect(merged('P4')).toBeGreaterThan(merged('P3'));
    expect(at.rows('pieces').find(piece => piece.id === 'P4')).toMatchObject({ releases: 0, turns_used: 2 });
    expect(events.filter(event => event.kind === 'check_failed')).toHaveLength(0);
    expect(at.rows('turns').every(turn => turn.outcome === 'ok')).toBe(true);
    expect(at.read('src/T4/browser.test.js')).toContain('src/T3/P3.txt');
  }, 60_000);

  describe('messages between developers (SMAT: any member may wake one that waits)', () => {
    const talk = async mode => {
      single({ mode, plan: '## Phase 1: Form\n- [ ] Add one input\n- [ ] Add one button\n' });
      await build();
      expect(at.rows('turns').map(turn => turn.outcome)).not.toContain('failed');
      return text => at.turns().filter(turn => turn.prompt.includes(text)).map(turn => turn.member);
    };

    it.each([['tell', 'The field is called name'], ['tell-wake', 'The form can be tried']])('give a waiting developer a turn while the other builds (%s)', async (mode, text) => {
      const toldOf = await talk(mode);
      expect(toldOf(text)).toHaveLength(1);
      const woken = at.turns().find(turn => turn.prompt.includes(text));
      expect(woken.prompt).toMatch(/woken by a message[\s\S]*crew piece add/);
    }, 60_000);

    it('sent as the last act are read before the round is reported', async () => {
      const toldOf = await talk('tell-last');
      const [reader] = toldOf('The form is in');
      expect(reader).toMatch(/^m[12]$/);
      const order = at.turns().map(turn => turn.member);
      expect(order.at(-1)).toBe('reporter');
    }, 60_000);

    it('to everyone wake nobody', async () => {
      const toldOf = await talk('tell-all');
      expect(toldOf('The form is in')).toEqual([]);
    }, 60_000);

    it('stop waking after two turns that changed nothing, and new work is still given out', async () => {
      const toldOf = await talk('chat');
      expect(toldOf('Message three')).toHaveLength(1);
      const claim = at.rows('events').find(event => event.kind === 'claim' && event.subject === 'P3');
      expect(claim.actor).toBe(toldOf('Message three')[0]);
    }, 60_000);
  });

  it('uses six concurrent developers for seven independent tasks and reuses a developer for the seventh', async () => {
    single({
      staffing: 'self', limits: { active: 6, total: 6 },
      plan: '## Phase 1: Parallel development\n' + Array.from({ length: 7 }, (_, i) => `- [ ] Build module ${i + 1}\n`).join(''),
    });
    await build();
    const turns = at.rows('turns').filter(turn => turn.member_id !== 'reporter');
    const peak = Math.max(...turns.map(turn => turns.filter(other =>
      other.started_at <= turn.started_at && other.ended_at > turn.started_at).length));
    expect(peak).toBe(6);
    expect(turns.map(turn => turn.outcome)).toEqual(Array(turns.length).fill('ok'));
    const events = at.rows('events');
    expect(events.filter(event => event.kind === 'joined')).toHaveLength(6);
    expect(events.filter(event => event.kind === 'merged')).toHaveLength(7);
    expect(events.filter(event => event.kind === 'claim' && event.subject !== 'P0')).toHaveLength(7);
  }, 60_000);

  it('makes at most two worktrees ready at the same time, and all of them in the end', async () => {
    single({
      staffing: 'self', limits: { active: 6, total: 6 },
      plan: '## Phase 1: Parallel development\n' + Array.from({ length: 6 }, (_, i) => `- [ ] Build module ${i + 1}\n`).join(''),
    });
    const service = createServices({ home: at.home });
    let now = 0;
    let most = 0;
    const crew = await at.crew({ autoChecks: true, services: {
      ...service, async start(folder, options) {
        now += 1;
        most = Math.max(most, now);
        try {
          await new Promise(resolve => setTimeout(resolve, 200));
          return await service.start(folder, options);
        } finally {
          now -= 1;
        }
      },
    } });
    crew.post({ type: 'brief', brief: BRIEF });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(most).toBe(2);
    expect(at.rows('events').filter(event => event.kind === 'joined')).toHaveLength(6);
  }, 60_000);

  it('splits the remaining development when resuming a single held piece with uncommitted work', async () => {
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
    at.env.STANDIN_MODE = 'paired-build';
    await build();
    pairedTurns();
    expect(at.turns().some(turn => turn.prompt.includes('crew piece add') && turn.prompt.includes('crew piece amend'))).toBe(true);
    expect(at.read('src/T1/half.txt')).toBe('half done\n');
  }, 60_000);

  it.each([{ count: 1 }, { limits: { active: 1 } }])('rejects a profile without room for two before any work (%o)', async options => {
    single(options);
    await expect(at.crew({ autoChecks: true })).rejects.toThrow(/standard.*at least two/i);
    expect(at.turns()).toEqual([]);
  });

  it('identifies a failed partner and waits for both members before retrying', async () => {
    single({ mode: 'paired-build' });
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
