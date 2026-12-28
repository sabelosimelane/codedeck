/**
 * Recruiting only for independent work that benefits (Spec §12 A05 and A06), against the board, the
 * service socket, the `crew` command and Git.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { planned } from '../test-support/board.js';
import { estimate, MINUTE, staffingRun } from '../test-support/staffing.js';

let run;
afterEach(async () => {
  await run?.close();
  run = undefined;
});
async function started(options) {
  run = await staffingRun(options);
  return run;
}

/** Two independent costly paths: m1 holds P1 and P2 is ready. */
const two = () => [planned('api', ['T1'], ['src/api/']), planned('form', ['T2'], ['src/form/'])];
const COSTLY = () => estimate({ P1: 8, P2: 6 });
const reply = async pending => {
  const done = await pending;
  expect([done.code, done.stderr]).toEqual([0, '']);
  return done.result;
};
const NO_PROJECTION = { withoutMs: null, withMs: null, gainMs: null, addedAgentMs: null };

describe('A05: a peer only when it saves time', () => {
  it('keeps a trivial task with its one member', async () => {
    await started({ reports: ['A typo'] });
    run.plan([planned('typo', ['T1'], ['README.md'])]);
    const before = run.turnsGiven();
    expect(await reply(run.recruit('P1', estimate({ P1: 1 })))).toMatchObject({ action: 'keep', code: 'not_open', memberId: null, ...NO_PROJECTION });
    expect(run.turnsGiven()).toEqual(before);
  });

  it('keeps a small second task whose start costs more than it saves', async () => {
    await started();
    run.plan(two());
    const before = run.turnsGiven();
    const answer = await reply(run.recruit('P2', estimate({ P1: 8, P2: 1 }, { startup: 2 })));
    expect(answer).toMatchObject({ action: 'keep', code: 'no_gain', memberId: null });
    expect(run.piece('P2')).toMatchObject({ status: 'open', claimed_by: null });
    expect(run.turnsGiven()).toEqual(before);
  });

  it('starts a peer for two independent costly paths and reserves its piece with it', async () => {
    await started();
    run.plan(two());
    const answer = await reply(run.recruit('P2', COSTLY()));
    expect(answer).toMatchObject({
      action: 'recruit', code: 'gain', pieceId: 'P2', memberId: 'm2', replayed: false,
      withoutMs: 14 * MINUTE, withMs: 9 * MINUTE, gainMs: 5 * MINUTE, addedAgentMs: 3 * MINUTE,
    });
    expect(run.members().find(one => one.id === 'm2')).toMatchObject({ status: 'preparing' });
    expect(run.piece('P2')).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    expect(run.internal).toEqual([]);
  });

  it('wakes an idle peer before it starts another', async () => {
    await started({ limits: { active: 3 } });
    run.member();
    run.plan(two());
    const answer = await reply(run.recruit('P2', COSTLY()));
    // No start-up is paid for one that is there already.
    expect(answer).toMatchObject({ action: 'wake', code: 'idle_peer', memberId: 'm2', gainMs: 5 * MINUTE, addedAgentMs: 2 * MINUTE });
    expect(run.members()).toHaveLength(2);
    expect(run.piece('P2')).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    expect(run.turnsGiven()).toEqual({ members: 2, wakes: 1 });
  });

  it('keeps the assignment when both cost the same', async () => {
    await started();
    run.plan(two());
    const answer = await reply(run.recruit('P2', estimate({ P1: 8, P2: 6 }, { startup: 0, briefing: 0, integration: 6 })));
    expect(answer).toMatchObject({ action: 'keep', code: 'no_gain', gainMs: 0 });
    expect(run.members()).toHaveLength(1);
  });

  it('gives the last slot to exactly one of two recruits at once', async () => {
    await started();
    run.plan([...two(), planned('mail', ['T2'], ['src/mail/'])]);
    const work = estimate({ P1: 8, P2: 6, P3: 6 });
    const answers = await Promise.all([reply(run.recruit('P2', work)), reply(run.recruit('P3', work))]);
    expect(answers.map(one => one.action).sort()).toEqual(['keep', 'recruit']);
    expect(answers.find(one => one.action === 'keep')).toMatchObject({ code: 'active_limit', memberId: null });
    expect(run.members()).toHaveLength(2);
    expect(run.pieces().filter(piece => piece.claimed_by === 'm2')).toHaveLength(1);
  });

  it('starts nothing twice when a request is sent again after a lost reply', async () => {
    await started({ limits: { active: 3 } });
    run.plan(two());
    const first = await reply(run.recruit('P2', COSTLY()));
    const after = run.turnsGiven();
    const again = await reply(run.recruit('P2', COSTLY()));
    expect(again).toMatchObject({ decision: first.decision, action: 'recruit', memberId: 'm2', replayed: true });
    expect(run.turnsGiven()).toEqual(after);
    expect(run.members()).toHaveLength(2);
  });

  it('wakes a peer only once for a request sent twice', async () => {
    await started({ limits: { active: 3 } });
    run.member();
    run.plan(two());
    await reply(run.recruit('P2', COSTLY()));
    expect(await reply(run.recruit('P2', COSTLY()))).toMatchObject({ action: 'wake', replayed: true });
    expect(run.turnsGiven()).toEqual({ members: 2, wakes: 1 });
  });

  it('gives nobody a turn for a refusal, however often it is asked', async () => {
    await started();
    run.plan(two());
    const before = run.turnsGiven();
    const tie = () => estimate({ P1: 8, P2: 6 }, { startup: 0, briefing: 0, integration: 6 });
    const answers = [await reply(run.recruit('P2', tie())), await reply(run.recruit('P2', tie()))];
    expect(answers.map(one => one.action)).toEqual(['keep', 'keep']);
    expect(answers[1].decision).toBe(answers[0].decision);
    expect(run.turnsGiven()).toEqual(before);
  });

  it('opens the piece again when the peer’s process does not start, without a turn or a release', async () => {
    await started();
    run.plan(two());
    await reply(run.recruit('P2', COSTLY()));
    const after = run.turnsGiven();
    run.board.startFailed(run.runId(), 'm2', 'the program could not be run');
    expect(run.members().find(one => one.id === 'm2')).toMatchObject({ status: 'failed' });
    expect(run.piece('P2')).toMatchObject({ status: 'open', claimed_by: null, releases: 0 });
    expect(run.turnsGiven()).toEqual(after);
    expect((await run.crew('m1', ['inbox'])).result.items.at(-1).text).toMatch(/P2|m2/);
  });
});

describe('what a decision was admitted on', () => {
  const inbox = async memberId => (await reply(run.crew(memberId, ['inbox']))).items.map(item => item.text).join('\n');
  const add = (covers, paths) => run.crew('m1', ['piece', 'add', '--title', 'Found', '--goal', 'Same cause', '--covers', covers, '--paths', paths]);

  it.each(['recruit', 'wake'])('reaches the peer of a %s: its output and stop condition', async action => {
    await started({ limits: { active: 3 } });
    if (action === 'wake') run.member();
    run.plan(two());
    expect(await reply(run.recruit('P2', COSTLY()))).toMatchObject({ action, memberId: 'm2' });
    const told = await inbox('m2');
    expect(told).toContain('Output: the second module with its tests');
    expect(told).toContain('Stop: when its tests pass');
    expect(told).toContain('Build P2.');
  });

  it('reaches the holder of a claimed piece: the units and paths of the attached work', async () => {
    await started();
    run.plan(two());
    expect(await reply(add('T1,T2', 'src/api/x.js,src/other/y.js'))).toMatchObject({ action: 'attach', pieceId: 'P1', memberId: 'm1' });
    const told = await inbox('m1');
    for (const part of ['Units: T1, T2', 'Paths: src/api/x.js, src/other/y.js', 'crew piece amend']) expect(told).toContain(part);
    expect(run.piece('P1')).toMatchObject({ paths: ['src/api/'], covers: ['T1'] });
  });

  it('stays with an open piece: the units and paths of the attached work', async () => {
    await started();
    run.plan(two());
    expect(await reply(add('T2', 'src/form/x.js,src/other/y.js'))).toMatchObject({ action: 'attach', pieceId: 'P2', memberId: null });
    const { goal } = (await reply(run.crew('m1', ['piece', 'show', 'P2'])));
    for (const part of ['Units: T2', 'Paths: src/form/x.js, src/other/y.js', 'crew piece amend']) expect(goal).toContain(part);
    expect(run.piece('P2')).toMatchObject({ paths: ['src/form/'], covers: ['T2'] });
  });

  it('says after a failed start and after a release that the reservation has ended, and starts nothing', async () => {
    for (const ended of ['start_failed', 'released']) {
      await run?.close();
      await started({ limits: { active: 3 } });
      run.plan(two());
      const first = await reply(run.recruit('P2', COSTLY()));
      if (ended === 'start_failed') run.board.startFailed(run.runId(), 'm2', 'no program');
      else {
        run.launch('m2');
        run.board.releaseByService(run.runId(), 'P2', 'it used its turns');
      }
      const after = run.turnsGiven();
      const again = await reply(run.recruit('P2', COSTLY()));
      expect(again).toEqual({ ...first, replayed: true, next: expect.stringMatching(new RegExp(`reservation has ended \\(${ended}\\).*P2 is open`)) });
      expect(run.turnsGiven()).toEqual(after);
      expect(run.piece('P2')).toMatchObject({ status: 'open', claimed_by: null });
    }
  });

  it('control: says while the peer is prepared that it is', async () => {
    await started({ limits: { active: 3 } });
    run.plan(two());
    const first = await reply(run.recruit('P2', COSTLY()));
    expect(first.next).toMatch(/prepares the new owner/);
    expect(await reply(run.recruit('P2', COSTLY()))).toEqual({ ...first, replayed: true });
  });
});

/** Twelve reports of three causes. */
const REPORTS = Array.from({ length: 12 }, (_, index) => `Report ${index + 1}`);
const units = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `T${from + index}`);
const causes = () => [
  planned('totals', units(1, 5), ['src/totals/']),
  planned('menu', units(6, 9), ['src/menu/']),
  planned('mail', units(10, 12), ['src/mail/']),
];
const done = () => run.units().filter(unit => unit.done === 1).length;

describe('A06: twelve reports of three causes', () => {
  it('keeps all twelve listed, and done only once the third cause has merged', async () => {
    await started({ reports: REPORTS });
    run.plan(causes());
    for (const [piece, folder, count] of [['P1', 'totals', 5], ['P2', 'menu', 9], ['P3', 'mail', 12]]) {
      if (piece !== 'P1') run.board.claim(run.as('m1'), { id: piece });
      run.commit('m1', { [`src/${folder}/fix.js`]: 'fixed\n' }, piece);
      expect((await run.finish('m1')).piece).toBe(piece);
      expect(run.units()).toHaveLength(12);
      expect(done()).toBe(count);
    }
  });

  it('refuses a second claim of a piece and a second piece for one member', async () => {
    await started({ reports: REPORTS });
    run.plan(causes());
    const peer = run.member();
    expect(() => run.board.claim(run.as(peer), { id: 'P1' })).toThrow(/claimed by m1/);
    expect(() => run.board.claim(run.as('m1'), { id: 'P2' })).toThrow(/already hold P1/);
  });

  it.each([
    ['an ancestor folder', 'src/'],
    ['a case variant', 'SRC/API/login.js'],
    ['a symlink', 'door/login.js'],
  ])('lets no second writer in through %s', async (_name, other) => {
    await started({ links: { door: 'src/api' } });
    run.plan([planned('api', ['T1'], ['src/api/']), planned('other', ['T2'], [other])]);
    const answer = await reply(run.recruit('P2', COSTLY()));
    expect(answer).toMatchObject({ action: 'keep', code: 'path_conflict', memberId: null });
    const peer = run.member();
    expect(() => run.board.claim(run.as(peer), { id: 'P2' })).toThrow(/overlap/);
    expect(run.piece('P2')).toMatchObject({ status: 'open', paths: [other] });
  });

  it('refuses a plan with a cycle whole', async () => {
    await started();
    expect(() => run.plan([planned('a', ['T1'], ['a/'], ['b']), planned('b', ['T2'], ['b/'], ['a'])])).toThrow(/cycle/);
    expect(run.pieces().map(piece => piece.id)).toEqual(['P0']);
  });

  it('attaches a report that belongs to an open or a claimed piece, and adds no second one', async () => {
    await started({ reports: REPORTS });
    run.plan(causes());
    for (const [covers, file, owner, memberId] of [['T1', 'src/totals/round.js', 'P1', 'm1'], ['T6', 'src/menu/close.js', 'P2', null]]) {
      const answer = await reply(run.crew('m1', ['piece', 'add', '--title', 'Found', '--goal', 'The same cause', '--covers', covers, '--paths', file]));
      expect(answer).toMatchObject({ action: 'attach', code: 'related_piece', pieceId: owner, memberId });
    }
    expect(run.pieces().map(piece => piece.id)).toEqual(['P0', 'P1', 'P2', 'P3']);
  });

  it('marks a note about merged files possibly outdated', async () => {
    await started();
    run.plan(two());
    run.board.noteAdd(run.as('m1'), { kind: 'fact', body: 'The login posts a form', paths: ['src/api/'] });
    run.commit('m1', { 'src/api/login.js': 'posts JSON\n' });
    await run.finish('m1');
    const [note] = run.board.noteSearch(run.as('m1'), { page: 1, size: 20 }).items;
    expect(note).toMatchObject({ id: 'N1', possibly_outdated_by: 'P1' });
  });

  it('lands two commits that do not overlap, one after the other, when both finish at once', async () => {
    await started();
    run.plan(two());
    await reply(run.recruit('P2', COSTLY()));
    run.launch('m2');
    const submitted = [run.commit('m1', { 'src/api/login.js': 'new\n' }), run.commit('m2', { 'src/form/login.js': 'new\n' })];
    const merged = await Promise.all([run.finish('m1'), run.finish('m2')]);
    expect(merged.map(one => one.piece)).toEqual(['P1', 'P2']);
    expect(run.integration()).toBe(merged[1].merged);
    for (const commit of [...submitted, ...merged.map(one => one.merged)]) expect(run.contains(commit), commit).toBe(true);
    expect(run.pieces().map(piece => piece.status)).toEqual(['merged', 'merged', 'merged']);
    expect(done()).toBe(2);
  });

  it('does not land the stale work of a member whose piece was taken back and given to another', async () => {
    await started();
    run.plan(two());
    await reply(run.recruit('P2', COSTLY()));
    run.launch('m2');
    const stale = run.commit('m2', { 'src/form/login.js': 'stale\n' });
    run.board.releaseByService(run.runId(), 'P2', 'it used its turns');
    run.commit('m1', { 'src/api/login.js': 'new\n' });
    await run.finish('m1');
    run.board.claim(run.as('m1'), { id: 'P2' });
    await expect((async () => run.finish('m2'))()).rejects.toThrow(/hold/);
    expect(run.contains(stale)).toBe(false);
    expect(run.piece('P2')).toMatchObject({ status: 'claimed', claimed_by: 'm1' });
  });

  it('has the reservation, as one member, after the crew dies between reserving and starting', async () => {
    await started({ limits: { active: 3 } });
    run.plan(two());
    const first = await reply(run.recruit('P2', COSTLY()));
    await run.restart();
    expect(run.board.resumeStarts(run.runId())).toEqual(['m2']);
    expect(run.piece('P2')).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    expect(await reply(run.recruit('P2', COSTLY()))).toMatchObject({ decision: first.decision, memberId: 'm2', replayed: true });
    expect(run.members()).toHaveLength(2);
  });
});
