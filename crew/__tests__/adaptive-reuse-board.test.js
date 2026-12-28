import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { insert } from '../src/board/rows.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { readCommand } from '../src/service/protocol.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';
import { crew } from '../test-support/client.js';

const sha = value => createHash('sha256').update(value).digest('hex');
let run;
afterEach(() => run?.close());

const hypothesis = (key, { symptoms = ['T1'], purpose = 'cause', paths = ['a'] } = {}) => ({
  cause: { key, claim: `${key} happens` }, symptoms, prediction: `${key} doubles the total`,
  probe: { file: `test/${key}.test.js`, name: 'fails' }, control: { file: `test/${key}.test.js`, name: 'control' },
  falsifier: 'The total stays right', stop: 'One contrast', purpose, paths, separate: null,
});

async function setup() {
  const { detailOf } = await import('../src/board/reuse-records.js');
  run = scriptedRun({ members: 3, staffing: 'self', limits: { active: 4, total: 6 } });
  const stops = [];
  const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver' }, onStops: list => stops.push(...list) });
  board.claim(run.as('m1'), { id: 'P0' });
  board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: [planned('first', ['T1'], ['a']), planned('second', ['T2'], ['b'])] });
  let receipts = 0;
  /** A finished focused test run, as the checks piece records it. */
  function receipt(test, result) {
    const id = `C${receipts += 1}`;
    const add = (actor, kind, body) => insert(run.db, 'events', {
      run_id: run.runId, at: new Date().toISOString(), actor, kind, subject: id, detail: detailOf(kind, { link: null, round: 1, ...body }),
    });
    const request = { runner: 'node', cwd: './', file: test.file, name: test.name, risk: 'totals', purpose: 'focused', reason: null, reads: [] };
    const digest = sha('same');
    add('m1', 'check_run', {
      request, key: sha(`${test.file} ${test.name}`), why: 'first', previous: null, changed: [],
      identity: {
        tree: 'a'.repeat(40), material: digest, base: 'b'.repeat(40), test: digest, fixtures: digest, configuration: digest,
        toolchain: digest, environment: digest, dependencies: null, map: null, risk: 'totals', coverage: digest,
      },
    });
    add('service', 'check_result', { result, exitCode: result === 'pass' ? 0 : 1, durationMs: 5, stable: true });
    return id;
  }
  /** A qualified contrast: the probe's and the control's outcomes decide the relation. */
  function contrast(id, given, relation = 'supports') {
    const failing = receipt(given.probe, relation === 'supports' ? 'fail' : 'pass');
    const control = receipt(given.control, 'pass');
    return {
      hypothesis: id, relation, explains: relation === 'supports' ? given.symptoms : [], basis: { kind: 'contrast', failing, control },
      observation: 'Probe and control differ', paths: [],
    };
  }
  const investigate = (given, member = 'm1') => board.investigate(run.as(member), given);
  const pieces = () => board.read(run.runId).pieces;
  const piece = id => pieces().find(one => one.id === id);
  const events = kind => run.db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind).map(row => ({ ...row, body: JSON.parse(row.detail) }));
  return { board, stops, receipt, contrast, investigate, pieces, piece, events };
}

/** H1 and H2 explain T1; H2 is at work in m2 with a fix assuming it; H3 is a control; H4 also explains T2. */
async function rivals({ turn = true } = {}) {
  const stage = await setup();
  const { board, investigate } = stage;
  const first = hypothesis('cache');
  const ids = {
    cache: investigate(first).piece, race: investigate(hypothesis('race')).piece,
    control: investigate(hypothesis('safety', { purpose: 'control' })).piece,
    wide: investigate(hypothesis('clock', { symptoms: ['T1', 'T2'] })).piece,
  };
  board.claim(run.as('m2'), { id: ids.race });
  if (turn) board.startTurn(run.runId, 'm2');
  const fix = board.pieceAdd(run.as('m1'), { ...planned('fix', ['T1'], ['c']), merge_after: [], assumes: 'H2' }).id;
  return { ...stage, first, ids: { ...ids, fix } };
}

describe('investigations on the board', () => {
  it('refuses every command outside an adaptive round', () => {
    run = scriptedRun();
    for (const command of ['investigate', 'evidence', 'conclude']) {
      expect(() => run.board[command](run.as('m1'), {})).toThrow(/Adaptive/);
    }
  });

  it('adds read-only work that is claimable while its paths are held, and cannot be finished', async () => {
    const { board, investigate, piece } = await setup();
    const reply = investigate(hypothesis('cache'));
    expect(reply).toMatchObject({ hypothesis: 'H1', created: true, claimedBy: null });
    expect(piece(reply.piece)).toMatchObject({ kind: 'work', covers: ['T1'], status: 'open', investigation: 'H1' });
    expect(piece('P1').investigation).toBeNull();
    expect(board.claim(run.as('m2'), { id: reply.piece }).status).toBe('claimed');
    expect(() => board.beginFinish(run.as('m2'))).toThrow(/conclude/);
  });

  it('gives a duplicate the existing investigation and writes nothing', async () => {
    const { investigate, events } = await setup();
    const first = investigate(hypothesis('cache'));
    const before = dump(run.db);
    const again = investigate({ ...hypothesis('cache'), prediction: 'Said in other words' }, 'm2');
    expect(again).toMatchObject({ hypothesis: 'H1', piece: first.piece, created: false });
    expect(dump(run.db)).toEqual(before);
    expect(events('claim').filter(one => one.subject === first.piece)).toEqual([]);
  });

  it('cancels redundant work, revokes the claim and asks for a stop on confirmation', async () => {
    const { board, contrast, first, ids, piece, stops, events } = await rivals();
    const token = run.members[1].token;
    const reply = board.evidence(run.as('m1'), contrast('H1', first));
    expect(reply).toMatchObject({ evidence: 'E1', accepted: true, state: 'confirmed', resolved: ['T1'], unexplained: ['T2'], stopped: ['m2'], replayed: false });
    expect([...reply.cancelled].sort()).toEqual([ids.cache, ids.race, ids.fix].sort());
    for (const id of [ids.race, ids.fix, ids.cache]) expect(piece(id)).toMatchObject({ status: 'dropped', claimed_by: null });
    // Necessary controls and a hypothesis with another open symptom stay live.
    expect(piece(ids.control).status).toBe('open');
    expect(piece(ids.wide).status).toBe('open');
    expect(stops).toEqual([expect.objectContaining({ memberId: 'm2', turn: 1, pieceId: ids.race, unconfirmed: false })]);
    expect(board.pendingStops(run.runId)).toEqual(stops);
    expect(events('piece_cancelled').find(one => one.subject === ids.race).body).toMatchObject({ memberId: 'm2', hypothesisId: 'H2', by: 'H1', generation: 1 });
    expect(board.memberOfToken(run.runId, token)).toBeNull();
    expect(() => board.beginFinish(run.as('m2'))).toThrow(/stopped/);
    expect(() => board.release(run.as('m2'), { reason: 'late' })).toThrow(/stopped/);
    expect(() => board.evidence(run.as('m2'), contrast('H2', hypothesis('race')))).toThrow(/stopped/);
  });

  it('replays the same evidence without writing', async () => {
    const { board, contrast, first } = await rivals();
    const evidence = contrast('H1', first);
    board.evidence(run.as('m1'), evidence);
    const before = dump(run.db);
    expect(board.evidence(run.as('m3'), evidence)).toMatchObject({ evidence: 'E1', accepted: true, replayed: true, cancelled: [], stopped: [] });
    expect(dump(run.db)).toEqual(before);
  });

  it('leaves nothing when a later write of the confirmation fails', async () => {
    const { board, contrast, first, stops } = await rivals();
    const evidence = contrast('H1', first);
    run.db.exec("CREATE TRIGGER fail_stop BEFORE INSERT ON events WHEN NEW.kind = 'stop_requested' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const before = dump(run.db);
    expect(() => board.evidence(run.as('m1'), evidence)).toThrow(/injected/);
    expect(dump(run.db)).toEqual(before);
    expect(stops).toEqual([]);
  });

  it('cancels nothing for a correlation', async () => {
    const { board, pieces, events } = await rivals();
    const before = pieces();
    const reply = board.evidence(run.as('m1'), {
      hypothesis: 'H1', relation: 'supports', explains: ['T1'], basis: { kind: 'correlation' }, observation: 'Both changed on Tuesday', paths: [],
    });
    expect(reply).toMatchObject({ accepted: false, state: 'open', cancelled: [], stopped: [] });
    expect(pieces()).toEqual(before);
    expect(events('stop_requested')).toEqual([]);
  });

  it('never stops the actor', async () => {
    const { board, contrast, ids, piece, stops } = await rivals();
    const reply = board.evidence(run.as('m2'), contrast('H2', hypothesis('race')));
    expect(reply.stopped).toEqual([]);
    expect(piece(ids.race).status).toBe('dropped');
    expect(stops).toEqual([]);
  });

  it('revokes a holder without an open turn and asks for no stop', async () => {
    const { board, contrast, first, ids, piece, stops } = await rivals({ turn: false });
    board.setStatus(run.runId, 'm2', 'waiting');
    expect(board.evidence(run.as('m1'), contrast('H1', first)).stopped).toEqual([]);
    expect(piece(ids.race)).toMatchObject({ status: 'dropped', claimed_by: null });
    expect(stops).toEqual([]);
  });

  it('keeps a member being stopped out of work until the stop is confirmed', async () => {
    const { board, contrast, first, events } = await rivals();
    board.evidence(run.as('m1'), contrast('H1', first));
    const [{ id }] = board.pendingStops(run.runId);
    board.endTurn(run.runId, 'm2', 1, {
      outcome: 'stopped', exitCode: null, conversationId: null, totals: { tokens: false, cost: false }, tokens: null, costUsd: null,
    });
    expect(() => board.startTurn(run.runId, 'm2')).toThrow(/stop/);
    board.setConversation(run.runId, 'm2', 'conversation-of-the-stopped-turn');
    const conversation = () => board.read(run.runId).members.find(one => one.id === 'm2').conversation_id;
    board.stopUnconfirmed(run.runId, id, 'The process group did not end');
    board.stopUnconfirmed(run.runId, id, 'Still there');
    expect(board.pendingStops(run.runId)[0].unconfirmed).toBe(true);
    board.stopConfirmed(run.runId, id, { via: 'turn_ended', tailTokens: null });
    board.stopConfirmed(run.runId, id, { via: 'restart', tailTokens: null });
    expect(board.pendingStops(run.runId)).toEqual([]);
    expect(conversation()).toBeNull();
    expect(events('stop_unconfirmed')).toHaveLength(1);
    expect(events('stop_confirmed').map(one => one.body)).toEqual([expect.objectContaining({ via: 'turn_ended', tailTokens: null })]);
    expect(board.status(run.as('m2')).you).toBe('m2');
  });

  it('reopens what a contradicted cause had made redundant, with a higher generation and its history', async () => {
    const { board, contrast, first, ids, piece, events } = await rivals({ turn: false });
    board.evidence(run.as('m1'), contrast('H1', first));
    const reply = board.evidence(run.as('m1'), contrast('H1', first, 'contradicts'));
    expect(reply).toMatchObject({ accepted: true, state: 'refuted', resolved: [] });
    expect(piece(ids.race)).toMatchObject({ status: 'open', claimed_by: null });
    const history = events('hypothesis_state').filter(one => one.subject === 'H2').map(one => [one.body.state, one.body.generation]);
    expect(history).toEqual([['redundant', 1], ['open', 2]]);
  });

  it('lands only the claim generation that is still live', async () => {
    const { board, contrast, first } = await rivals({ turn: false });
    const held = board.authoriseCheck(run.as('m1'));
    expect(held.piece.id).toBe('P1');
    board.claim(run.as('m3'), { id: 'P2' });
    const { piece, generation } = board.beginFinish(run.as('m3'));
    expect(generation).toBe(1);
    expect(board.landable(run.runId, piece.id, generation)).toBe(true);
    expect(board.landable(run.runId, piece.id, generation + 1)).toBe(false);
    board.evidence(run.as('m1'), contrast('H1', first));
    expect(() => board.authoriseCheck(run.as('m2'))).toThrow(/claim/);
  });

  it('leaves no piece depending on a cancelled one', async () => {
    const { board, contrast, first, ids, piece } = await rivals({ turn: false });
    const add = (key, extra) => board.pieceAdd(run.as('m1'), { ...planned(key, ['T2'], [`${key}.js`]), merge_after: [], ...extra }).id;
    const built = add('built-on', { depends_on: [ids.fix] });
    const further = add('further', { depends_on: [built] });
    const beside = add('beside', { merge_after: [ids.fix] });
    const { cancelled } = board.evidence(run.as('m1'), contrast('H1', first));
    expect(cancelled).toEqual(expect.arrayContaining([ids.fix, built, further]));
    for (const id of [built, further]) expect(piece(id).status).toBe('dropped');
    expect(piece(beside)).toMatchObject({ status: 'open', merge_after: [] });
    // The plan stays sound: more work can still be added.
    expect(add('more', {}).startsWith('P')).toBe(true);
  });

  it('refuses to investigate in a round with declared repair issues', async () => {
    const { investigate } = await setup();
    const add = (kind, value) => insert(run.db, 'events', {
      run_id: run.runId, at: new Date().toISOString(), actor: 'service', kind, subject: '1', detail: JSON.stringify(value),
    });
    add('repair_round', { workflowRunId: '11111111-1111-4111-8111-111111111111', count: 1 });
    add('repair_issue', { issueId: sha('issue'), checkId: 'T1' });
    const before = dump(run.db);
    expect(() => investigate(hypothesis('cache'))).toThrow(/repair/);
    expect(dump(run.db)).toEqual(before);
  });

  it('closes a held investigation only after its evidence was published', async () => {
    const { board, investigate, piece } = await setup();
    const { piece: id } = investigate(hypothesis('cache'));
    board.claim(run.as('m2'), { id });
    expect(() => board.conclude(run.as('m2'), { result: 'inconclusive', reason: 'No contrast' })).toThrow(/evidence/);
    board.evidence(run.as('m2'), {
      hypothesis: 'H1', relation: 'inconclusive', explains: [], basis: { kind: 'assertion' }, observation: 'Could not tell', paths: [],
    });
    expect(board.conclude(run.as('m2'), { result: 'inconclusive', reason: 'No contrast' })).toMatchObject({ hypothesis: 'H1', state: 'inconclusive' });
    expect(piece(id)).toMatchObject({ status: 'dropped', claimed_by: null });
  });

  it('serves the commands over the protocol and the command line', async () => {
    const { board } = await setup();
    expect(readCommand('investigate', hypothesis('cache'))).toMatchObject({ run: 'investigate' });
    expect(() => readCommand('investigate', { ...hypothesis('cache'), falsifier: '' })).toThrow();
    expect(() => readCommand('conclude', { result: 'confirmed', reason: 'x' })).toThrow();
    expect(readCommand('piece.add', { title: 't', goal: 'g', covers: ['T1'], paths: ['c'], assumes: 'H1' }).args.assumes).toBe('H1');
    const socketPath = socketPathFor(run.home, run.runId);
    const server = createCrewServer({ board, socketPath, runId: run.runId });
    await server.listen();
    try {
      const env = { CREW_SOCKET: socketPath, CREW_TOKEN: run.members[0].token };
      const file = run.folder.root + '/hypothesis.json';
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, JSON.stringify(hypothesis('cache')));
      expect((await crew(env, ['investigate', '--file', file])).result).toMatchObject({ hypothesis: 'H1', created: true });
      expect((await crew(env, ['conclude', '--result', 'refuted', '--reason', 'No'])).stderr).toContain('investigation');
    } finally {
      await server.close();
    }
  });
});
