/** What holds however evidence arrives, after a restart, and when the inputs of a check differ. Names are invented. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { detailOf } from '../src/board/reuse-records.js';
import { insert } from '../src/board/rows.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';

const sha = value => createHash('sha256').update(value).digest('hex');
let run;
let reopened;
afterEach(() => { reopened?.close(); reopened = undefined; run.close(); });

const hypothesis = (key, symptoms = ['T1']) => ({
  cause: { key, claim: `${key} happens` }, symptoms, prediction: `${key} doubles the total`,
  probe: { file: `test/${key}.test.js`, name: 'fails' }, control: { file: `test/${key}.test.js`, name: 'control' },
  falsifier: 'The total stays right', stop: 'One contrast', purpose: 'cause', paths: ['a'], separate: null,
});
const CACHE = hypothesis('cache');
const RACE = hypothesis('race');
const CLOCK = hypothesis('clock', ['T2']);

/** H1 cache and H2 race explain T1; H3 clock explains T2. m2 is at work on H2. */
function stage() {
  run = scriptedRun({ members: 2, staffing: 'self', limits: { active: 3, total: 4 } });
  let receipts = 0;
  const open = db => createBoard({ db, home: run.home, adaptive: { intent: 'deliver' } });
  const board = open(run.db);
  board.claim(run.as('m1'), { id: 'P0' });
  board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: [planned('first', ['T1'], ['a']), planned('second', ['T2'], ['b'])] });
  const pieces = [CACHE, RACE, CLOCK].map(one => board.investigate(run.as('m1'), one).piece);
  board.claim(run.as('m2'), { id: pieces[1] });
  board.startTurn(run.runId, 'm2');

  function receipt(test, result, inputs) {
    const id = `C${receipts += 1}`;
    const add = (actor, kind, body) => insert(run.db, 'events', {
      run_id: run.runId, at: new Date().toISOString(), actor, kind, subject: id, detail: detailOf(kind, { link: null, round: 1, ...body }),
    });
    const digest = sha('same');
    add('m1', 'check_run', {
      request: { runner: 'node', cwd: './', file: test.file, name: test.name, risk: 'totals', purpose: 'focused', reason: null, reads: [] },
      key: sha(`${test.file} ${test.name}`), why: 'first', previous: null, changed: [],
      identity: {
        tree: 'a'.repeat(40), material: sha(inputs), base: 'b'.repeat(40), test: digest, fixtures: digest, configuration: digest,
        toolchain: digest, environment: digest, dependencies: null, map: null, risk: 'totals', coverage: digest,
      },
    });
    add('service', 'check_result', { result, exitCode: result === 'pass' ? 0 : 1, durationMs: 5, stable: true });
    return id;
  }
  const contrast = (id, given, { probeInputs = 'same', controlInputs = 'same' } = {}) => ({
    hypothesis: id, relation: 'supports', explains: given.symptoms,
    basis: { kind: 'contrast', failing: receipt(given.probe, 'fail', probeInputs), control: receipt(given.control, 'pass', controlInputs) },
    observation: 'Probe and control differ', paths: [],
  });
  const publish = (evidence, on = board) => on.evidence(run.as('m1'), evidence);
  const statuses = (on = board) => pieces.map(id => on.read(run.runId).pieces.find(piece => piece.id === id).status);
  const restart = () => {
    reopened = openDatabase(path.join(run.home, 'crew.db'));
    return open(reopened);
  };
  return { board, contrast, publish, statuses, restart, pieces };
}

describe('the order of the evidence', () => {
  it.each([
    ['cache first', 'H1', CACHE, 'H2', RACE, ['dropped', 'dropped', 'open']],
    ['race first', 'H2', RACE, 'H1', CACHE, ['dropped', 'dropped', 'open']],
  ])('settles the symptom once with %s, and keeps the late finding without undoing anything', (_name, first, one, late, other, after) => {
    const { contrast, publish, statuses } = stage();
    const later = contrast(late, other);
    expect(publish(contrast(first, one))).toMatchObject({ accepted: true, state: 'confirmed', resolved: ['T1'], unexplained: ['T2'] });
    expect(statuses()).toEqual(after);
    expect(publish(later)).toMatchObject({ accepted: true, state: 'redundant', cancelled: [], stopped: [] });
    expect(statuses()).toEqual(after);
  });

  it('cancels nothing for a correlation, and settles on the contrast that follows it', () => {
    const { contrast, publish, statuses } = stage();
    const correlation = { hypothesis: 'H1', relation: 'supports', explains: ['T1'], basis: { kind: 'correlation' }, observation: 'Both moved', paths: [] };
    expect(publish(correlation)).toMatchObject({ accepted: false, state: 'open', cancelled: [] });
    expect(statuses()).toEqual(['open', 'claimed', 'open']);
    expect(publish(contrast('H1', CACHE))).toMatchObject({ accepted: true, stopped: ['m2'] });
  });

  it('leaves a symptom nothing has explained live, whatever was confirmed beside it', () => {
    const { contrast, publish, statuses, board, pieces } = stage();
    publish(contrast('H1', CACHE));
    expect(statuses()).toEqual(['dropped', 'dropped', 'open']);
    board.release(run.as('m1'), { reason: 'turning to what is left' });
    expect(board.claim(run.as('m1'), { id: pieces[2] })).toMatchObject({ status: 'claimed' });
  });
});

describe('after a restart', () => {
  it('keeps the pending stop, the refusal of the stopped member and the settled cause, and writes nothing twice', () => {
    const { contrast, publish, board, restart, statuses } = stage();
    const evidence = contrast('H1', CACHE);
    publish(evidence);
    const pending = board.pendingStops(run.runId);
    const after = restart();
    expect(after.pendingStops(run.runId)).toEqual(pending);
    expect(statuses(after)).toEqual(['dropped', 'dropped', 'open']);
    expect(() => after.release(run.as('m2'), { reason: 'late' })).toThrow(/stopped/);
    const before = dump(run.db);
    expect(publish(evidence, after)).toMatchObject({ replayed: true, accepted: true, cancelled: [], stopped: [] });
    expect(after.investigate(run.as('m1'), CACHE)).toMatchObject({ hypothesis: 'H1', created: false });
    expect(dump(run.db)).toEqual(before);
  });

  it('confirms a stop that was pending before it, once', () => {
    const { contrast, publish, board, restart } = stage();
    publish(contrast('H1', CACHE));
    const [{ id }] = board.pendingStops(run.runId);
    const after = restart();
    after.stopConfirmed(run.runId, id, { via: 'restart', tailTokens: null });
    after.stopConfirmed(run.runId, id, { via: 'restart', tailTokens: null });
    expect(after.pendingStops(run.runId)).toEqual([]);
    expect(reopened.prepare("SELECT count(*) FROM events WHERE kind = 'stop_confirmed'").pluck().get()).toBe(1);
  });
});

describe('the inputs of a check', () => {
  it.each([
    ['a shared file changed before the control', { controlInputs: 'changed' }],
    ['a shared file changed after the probe was run again', { probeInputs: 'changed' }],
  ])('refuses a contrast when %s', (_name, inputs) => {
    const { contrast, publish, statuses } = stage();
    expect(publish(contrast('H1', CACHE, inputs))).toMatchObject({ accepted: false, reason: 'different_inputs', cancelled: [] });
    expect(statuses()).toEqual(['open', 'claimed', 'open']);
  });

  it('accepts a contrast run on the same inputs, whichever they are', () => {
    const { contrast, publish } = stage();
    expect(publish(contrast('H1', CACHE, { probeInputs: 'changed', controlInputs: 'changed' }))).toMatchObject({ accepted: true, reason: 'contrast' });
  });
});
