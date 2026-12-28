/** Persistence and the CLI read model for investigation, stop, and check events. */
import { symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { outcomeDetail } from '../src/board/staffing-records.js';
import { insert, readRows } from '../src/board/rows.js';
import { scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';

const workflowRunId = '00000000-0000-4000-8000-000000000051';
const at = '2026-01-05T09:00:00.000Z';
const link = { workflowRunId, stepIndex: 1, attempt: 2 };
const query = { workflowRunId, afterSeq: 0, size: 100 };
const hash = 'a'.repeat(64);
const git = 'b'.repeat(40);
const probe = { file: 'probe.test.js', name: 'shows the failure' };
const hypothesis = {
  cause: { key: 'incorrect-input', claim: 'The probe receives the wrong input' }, symptoms: ['T1.input'],
  prediction: 'The probe receives null', probe, control: { ...probe, name: 'passes with valid input' },
  falsifier: 'The probe receives valid input', stop: 'The contrast is known',
  purpose: 'cause', paths: ['probe.test.js'], separate: null,
};
const request = {
  runner: 'node', cwd: './', ...probe, risk: 'incorrect-input', purpose: 'focused', reason: null, reads: [],
};
const identity = {
  tree: git, material: hash, base: git, test: hash, fixtures: hash, configuration: hash, toolchain: hash,
  environment: hash, dependencies: hash, map: [probe.file], risk: request.risk, coverage: hash,
};
const reference = { hypothesisId: 'H1', by: 'H2' };
const cases = [
  ['hypothesis', 'H1', 'm1', { pieceId: 'P1', hypothesis }],
  ['hypothesis_state', 'H1', 'm1', { state: 'open', generation: 1, evidenceId: null, by: null, explains: [] }],
  ['evidence', 'E1', 'm1', { evidence: { hypothesis: 'H1', relation: 'inconclusive', explains: [], basis: { kind: 'assertion' },
    observation: 'No contrast yet', paths: [] }, digest: hash, ok: false, reason: 'unproven' }],
  ['stop_requested', 'S1', 'm1', { memberId: 'm2', turn: 1, pieceId: 'P1', generation: 1, ...reference }],
  ['stop_unconfirmed', 'S1', 'service', { reason: 'Process group is still live', elapsedMs: 15_000 }],
  ['stop_confirmed', 'S1', 'service', { via: 'turn_ended', elapsedMs: 20_000, tailTokens: null }],
  ['piece_cancelled', 'P1', 'm1', { memberId: null, generation: 0, ...reference }],
  ['assumption', 'P2', 'm1', { hypothesisId: 'H1' }],
  ['check_run', 'C1', 'm1', { request, key: hash, identity, why: 'first', previous: null, changed: [] }],
  ['check_result', 'C1', 'service', { result: 'pass', exitCode: 0, durationMs: 4, stable: true }],
  ['check_use', 'C1', 'm1', { how: 'reused', changed: [], comparison: null }],
];
const records = () => import('../src/board/reuse-records.js');
const event = (kind, subject, actor, value) => ({ id: 7, run_id: workflowRunId, at, kind, actor, subject, detail: JSON.stringify(value) });
const fieldsOf = body => ({ link, round: 1, ...body });
let run;
afterEach(() => { run?.close(); run = undefined; });

function put(kind, subject, actor, body, scopes = link) {
  insert(run.db, 'events', { run_id: run.runId, kind, subject, actor, at, detail: JSON.stringify(fieldsOf({ version: 1, link: scopes, ...body })) });
  return readRows(run.db, 'events').at(-1).id;
}

describe('adaptive-reuse journal records', () => {
  it.each(cases)('round-trips %s and rejects every missing or malformed field at both edges', async (kind, subject, actor, body) => {
    const { detailOf, checkedRecord } = await records();
    const fields = fieldsOf(body);
    const stored = { version: 1, ...fields };
    expect(JSON.parse(detailOf(kind, fields))).toEqual(stored);
    expect(checkedRecord(event(kind, subject, actor, stored))).toEqual(stored);
    for (const field of Object.keys(fields)) {
      const { [field]: _removed, ...missing } = fields;
      const malformed = { ...fields, [field]: typeof fields[field] === 'boolean' ? null : false };
      for (const invalid of [missing, malformed]) {
        expect(() => detailOf(kind, invalid)).toThrow();
        expect(() => checkedRecord(event(kind, subject, actor, { version: 1, ...invalid }))).toThrow();
      }
    }
    expect(() => detailOf(kind, { ...fields, version: 2 })).toThrow(/version/);
    expect(() => checkedRecord(event(kind, subject, actor, fields))).toThrow(/version/);
    expect(() => detailOf(kind, { ...fields, unknown: true })).toThrow();
    expect(() => checkedRecord(event(kind, 'invalid', actor, stored))).toThrow(/subject/);
    expect(() => checkedRecord(event(kind, subject, actor === 'service' ? 'm1' : 'owner', stored))).toThrow(/actor/);
  });

  it.each([
    ['hypothesis', 'hypothesis', ['cause', 'symptoms', 'prediction', 'probe', 'control', 'falsifier', 'stop', 'purpose', 'paths', 'separate']],
    ['evidence', 'evidence', ['hypothesis', 'relation', 'explains', 'basis', 'observation', 'paths']],
    ['check_run', 'request', Object.keys(request)],
    ['check_run', 'identity', Object.keys(identity)],
    ['hypothesis', 'link', Object.keys(link)],
    ['check_use', 'comparison', ['from', 'to', 'files', 'digest']],
  ])('guards nested %s %s fields at both edges', async (kind, key, names) => {
    const { detailOf, checkedRecord } = await records();
    const [, subject, actor, body] = cases.find(row => row[0] === kind);
    const fields = fieldsOf(body);
    if (key === 'comparison') fields.comparison = { from: hash, to: 'b'.repeat(64), files: [probe.file], digest: hash };
    for (const name of names) {
      const { [name]: _removed, ...nested } = fields[key];
      const invalid = { ...fields, [key]: nested };
      expect(() => detailOf(kind, invalid)).toThrow();
      expect(() => checkedRecord(event(kind, subject, actor, { version: 1, ...invalid }))).toThrow();
    }
  });

  it('accepts a cancelled staffing outcome', () => {
    expect(JSON.parse(outcomeDetail({ result: 'cancelled', elapsedMs: 0 }))).toEqual({ version: 1, result: 'cancelled', elapsedMs: 0 });
  });
});

describe('adaptive-reuse page', () => {
  const read = async (changes = {}) => (await import('../src/reuse-page.js')).reusePage(run.home, { ...query, ...changes });

  it('pages by sequence and withholds unlinked rows, including in the actual CLI', async () => {
    run = scriptedRun();
    const [, subject, actor, body] = cases[0];
    const first = put('hypothesis', subject, actor, body);
    put('hypothesis', 'H2', actor, body, null);
    put('hypothesis', 'H3', actor, body, { ...link, workflowRunId: run.runId });
    const last = put(...cases[1]);
    const page = await read({ size: 1 });
    expect(page).toMatchObject({ afterSeq: 0, throughSeq: first, hasMore: true, data: [{
      seq: first, at, kind: 'hypothesis', subject, actor, crewRunId: run.runId, ...link, round: 1, body,
    }] });
    expect(await read({ afterSeq: first })).toMatchObject({ throughSeq: last, hasMore: false, data: [{ seq: last, kind: 'hypothesis_state' }] });
    expect(await read({ afterSeq: last })).toMatchObject({ throughSeq: last, hasMore: false, data: [] });
    symlinkSync(run.home, `${run.folder.root}/.codedeck-crew`);
    const result = spawnSync(process.execPath, [BIN, 'reuse', JSON.stringify({ ...query, size: 1 })], {
      env: { ...process.env, HOME: run.folder.root }, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data).toEqual(page.data);
  });

  it.each([
    [1, 0], [2, 0], [4, 3], [5, 3], [9, 8], [10, 8],
  ])('refuses reference case %i pointing to an absent or later journal row', async (child, parent) => {
    run = scriptedRun();
    put(...cases[child]);
    await expect(read()).rejects.toThrow(/events row .*must follow/);
    put(...cases[parent]);
    await expect(read()).rejects.toThrow(/events row .*must follow/);
  });

  it('accepts check and stop continuations in order and refuses a repeated stop confirmation', async () => {
    run = scriptedRun();
    for (const index of [3, 4, 5, 8, 9, 10]) put(...cases[index]);
    expect((await read()).data.map(row => row.kind)).toEqual([3, 4, 5, 8, 9, 10].map(index => cases[index][0]));
    put(...cases[5]);
    await expect(read()).rejects.toThrow(/duplicate stop_confirmed/);
  });

  it('loads a valid investigation detail larger than 2000 characters', async () => {
    run = scriptedRun();
    const large = { ...cases[0][3], hypothesis: { ...hypothesis, paths: Array.from({ length: 25 }, (_, i) => `cases/${i}-${'j'.repeat(90)}.js`) } };
    const seq = put('hypothesis', 'H1', 'm1', large);
    expect((await read()).data).toEqual([expect.objectContaining({ seq, body: large })]);
  });
});
