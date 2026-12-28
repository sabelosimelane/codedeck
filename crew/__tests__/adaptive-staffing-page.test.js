/** The journal of staffing decisions and the page CodeDeck reads it by. */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { checkedDecision, checkedOutcome, DECISION, decisionDetail, OUTCOME, outcomeDetail } from '../src/board/staffing-records.js';
import { insert, readRows, update } from '../src/board/rows.js';
import { staffingPage } from '../src/staffing-page.js';
import { dump, scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';

let run;
afterEach(() => { run?.close(); run = undefined; });

const workflowRunId = '00000000-0000-4000-8000-000000000051';
const other = '00000000-0000-4000-8000-000000000052';
const secondBoard = '00000000-0000-4000-8000-000000000053';
const link = { workflowRunId, stepIndex: 1, attempt: 2 };
const query = { workflowRunId, afterSeq: 0, size: 100 };
const at = seconds => new Date(Date.UTC(2026, 0, 5, 9, 0, seconds)).toISOString();

const estimate = {
  basis: { kind: 'comparable', evidence: 'an invented earlier piece of this size' },
  work: [{ piece: 'P1', ms: 480_000 }, { piece: 'P2', ms: 360_000 }],
  startupMs: 60_000, briefingMs: 60_000, integrationMs: 60_000, verificationMs: 0,
  exclusive: [], output: 'the finished form', stop: 'the form test passes',
};
const recruited = {
  link, round: 1, action: 'recruit', code: 'gain', config: 'builder', pieceId: 'P2', memberId: 'm2',
  requestDigest: 'a'.repeat(64), boardDigest: 'b'.repeat(64), estimate,
  withoutMs: 840_000, withMs: 540_000, gainMs: 300_000, addedAgentMs: 180_000,
};
const nothing = { withoutMs: null, withMs: null, gainMs: null, addedAgentMs: null };
const woken = { ...recruited, action: 'wake', code: 'idle_peer', addedAgentMs: 120_000 };
const kept = { ...recruited, action: 'keep', code: 'no_gain', memberId: null, withoutMs: 840_000, withMs: 840_000, gainMs: 0 };
const refused = { ...recruited, action: 'keep', code: 'no_basis', memberId: null, estimate: null, ...nothing };
const attached = { ...recruited, action: 'attach', code: 'related_piece', config: null, estimate: null, ...nothing };
const merged = { result: 'merged', elapsedMs: 600_000 };

function put(kind, subject, detail, { actor = kind === DECISION ? 'm1' : 'service', runId = run.runId, second = 0 } = {}) {
  insert(run.db, 'events', { run_id: runId, at: at(second), actor, kind, subject, detail });
  return readRows(run.db, 'events').at(-1);
}
const decide = (subject = 'D1', changes = {}, options) => put(DECISION, subject, decisionDetail({ ...recruited, ...changes }), options);
const observe = (subject = 'D1', changes = {}, options) => put(OUTCOME, subject, outcomeDetail({ ...merged, ...changes }), options);
const open = () => { run = scriptedRun(); };
const read = (changes = {}) => staffingPage(run.home, { ...query, ...changes });
const ids = data => data.map(row => `${row.decisionId} ${row.phase}`);
const event = (kind, detail, changes = {}) => ({ id: 7, run_id: other, at: at(0), actor: kind === DECISION ? 'm1' : 'service', kind, subject: 'D1', detail: JSON.stringify(detail), ...changes });

describe('adaptive-staffing: the page', () => {
  it('gives a decision and later its outcome, and never changes a row it gave', () => {
    open();
    const { id: first } = decide();
    const decided = {
      seq: first, at: at(0), phase: 'decided', crewRunId: run.runId, ...link, round: 1, decisionId: 'D1', requester: 'm1',
      action: 'recruit', code: 'gain', config: 'builder', pieceId: 'P2', memberId: 'm2', estimate,
      withoutMs: 840_000, withMs: 540_000, gainMs: 300_000, addedAgentMs: 180_000, result: null, elapsedMs: null,
    };
    const before = read();
    expect(before).toEqual({ asOf: expect.stringMatching(/^\d{4}-.*Z$/), afterSeq: 0, throughSeq: first, hasMore: false, data: [decided] });
    const { id: last } = observe('D1', {}, { second: 600 });
    const stored = dump(run.db);
    expect(read().data).toEqual([decided, { ...decided, seq: last, at: at(600), phase: 'observed', ...merged }]);
    expect(read({ afterSeq: before.throughSeq }).data).toEqual(read().data.slice(1));
    expect(dump(run.db)).toEqual(stored);
  });

  it('gives a wake, a refusal and an attachment as they were decided', () => {
    open();
    decide('D1', woken);
    decide('D2', kept);
    decide('D3', refused);
    decide('D4', attached);
    expect(read().data.map(row => [row.action, row.code, row.config, row.memberId, row.estimate === null, row.gainMs])).toEqual([
      ['wake', 'idle_peer', 'builder', 'm2', false, 300_000], ['keep', 'no_gain', 'builder', null, false, 0],
      ['keep', 'no_basis', 'builder', null, true, null], ['attach', 'related_piece', null, 'm2', true, null],
    ]);
  });

  it.each([1, 2, 3])('pages of %i lose and repeat nothing while rows are added between them', size => {
    open();
    decide('D1');
    decide('D2', kept);
    const later = [() => observe('D1'), () => decide('D3'), () => observe('D3', { result: 'released' })];
    const rows = [];
    for (let afterSeq = 0, more = true; more || later.length;) {
      const page = read({ afterSeq, size });
      expect(page.data.length).toBeLessThanOrEqual(size);
      rows.push(...page.data);
      ({ throughSeq: afterSeq, hasMore: more } = page);
      later.shift()?.();
      if (!more) more = read({ afterSeq, size }).data.length > 0;
    }
    expect(rows).toEqual(read().data);
    expect(ids(rows)).toEqual(['D1 decided', 'D2 decided', 'D1 observed', 'D3 decided', 'D3 observed']);
  });

  it('says whether more follows, and answers an empty page past the end', () => {
    open();
    decide('D1');
    const { id } = decide('D2');
    expect(read({ size: 1 })).toMatchObject({ hasMore: true, throughSeq: id - 1 });
    expect(read({ size: 2 })).toMatchObject({ hasMore: false, throughSeq: id });
    expect(read({ afterSeq: id })).toMatchObject({ hasMore: false, afterSeq: id, throughSeq: id, data: [] });
  });

  it('leaves out a decision without a link and those of another run, and joins two boards in one order', () => {
    open();
    decide('D1', { link: null });
    observe('D1');
    decide('D2', { link: { ...link, workflowRunId: other } });
    observe('D2');
    expect(read().data).toEqual([]);
    insert(run.db, 'crew_runs', { ...readRows(run.db, 'crew_runs')[0], id: secondBoard, run_worktree: '/srv/other' });
    decide('D3');
    decide('D1', {}, { runId: secondBoard });
    observe('D3');
    observe('D1', {}, { runId: secondBoard });
    expect(read().data.map(row => [row.crewRunId === secondBoard, row.decisionId, row.phase])).toEqual([
      [false, 'D3', 'decided'], [true, 'D1', 'decided'], [false, 'D3', 'observed'], [true, 'D1', 'observed'],
    ]);
    expect(ids(read({ workflowRunId: other }).data)).toEqual(['D2 decided', 'D2 observed']);
  });

  it('refuses records that do not fit together, by row and without their content', () => {
    open();
    decide('D1');
    const orphan = observe('D2');
    expect(read).toThrow(`events row ${orphan.id}: staffing_outcome must match a staffing_decision`);
    update(run.db, 'events', { id: orphan.id }, { subject: 'D1' });
    expect(read().data).toHaveLength(2);
    const twice = observe('D1');
    expect(read).toThrow(`events row ${twice.id}: duplicate staffing_outcome`);
    update(run.db, 'events', { id: twice.id }, { kind: DECISION, actor: 'm1', detail: decisionDetail(recruited) });
    expect(read).toThrow(`events row ${twice.id}: duplicate staffing_decision`);
    update(run.db, 'events', { id: twice.id }, { subject: 'D3', detail: decisionDetail(kept) });
    const refusal = observe('D3');
    expect(read).toThrow(`events row ${refusal.id}: staffing_outcome must match a decision to recruit or wake`);
    run.db.prepare('DELETE FROM events WHERE id = ?').run(refusal.id);
    // Stored before the decision it is about.
    update(run.db, 'events', { id: orphan.id }, { subject: 'D4' });
    decide('D4');
    expect(read).toThrow(`events row ${orphan.id}: staffing_outcome must follow its staffing_decision`);
  });

  it('refuses damaged JSON instead of passing over it', () => {
    open();
    const { id } = put(DECISION, 'D1', 'private');
    expect(read).toThrow(`events row ${id}: staffing_decision detail must be JSON`);
    update(run.db, 'events', { id }, { detail: decisionDetail(recruited) });
    const late = put(OUTCOME, 'D1', 'private');
    expect(read).toThrow(`events row ${late.id}: staffing_outcome detail must be JSON`);
  });

  it('answers an empty page where no crew has run, and creates nothing', () => {
    open();
    const home = `${run.folder.root}/none`;
    expect(staffingPage(home, { ...query, afterSeq: 3 })).toEqual({ asOf: expect.any(String), afterSeq: 3, throughSeq: 3, hasMore: false, data: [] });
    expect(existsSync(home)).toBe(false);
  });

  it.each([
    ['workflowRunId', null], ['workflowRunId', 'x'], ['workflowRunId', undefined], ['afterSeq', -1], ['afterSeq', 0.5], ['afterSeq', '0'],
    ['afterSeq', Number.MAX_SAFE_INTEGER + 1], ['size', 0], ['size', 101], ['size', '1'], ['size', undefined], ['other', true],
  ])('refuses the query with %s %j before reading', (field, value) => {
    expect(() => staffingPage('/unused', { ...query, [field]: value })).toThrow(field === 'other' ? /no other fields/ : field);
  });

  it('requires a home and a query object', () => {
    expect(() => staffingPage(null, query)).toThrow(/staffing home/);
    expect(() => staffingPage('/unused', null)).toThrow(/staffing query/);
  });

  it('serves the command, without creating a missing store, and refuses malformed queries', () => {
    open();
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(JSON.parse(invoke('staffing', JSON.stringify({ ...query, afterSeq: 7 })).stdout))
      .toEqual({ asOf: expect.any(String), afterSeq: 7, throughSeq: 7, hasMore: false, data: [] });
    expect(existsSync(`${home}/.codedeck-crew`)).toBe(false);
    expect(invoke('staffing', 'private string').stderr).toMatch(/staffing query must be JSON\s*$/);
    expect(invoke('staffing', JSON.stringify({ ...query, page: 0 }))).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/no other fields/) });
    expect(invoke('staffing', '{}', '{}').stderr).toMatch(/one query/);
    expect(invoke('nothing-like-it').stderr).toMatch(/Available: .*\bstaffing\b/);
  });
});

describe('adaptive-staffing: the records', () => {
  const decision = JSON.parse(JSON.stringify({ version: 1, ...recruited }));
  const outcome = { version: 1, ...merged };

  it('writes exactly the agreed keys and reads them back', () => {
    expect(Object.keys(JSON.parse(decisionDetail(recruited)))).toEqual(['version', 'link', 'round', 'action', 'code', 'config', 'pieceId', 'memberId',
      'requestDigest', 'boardDigest', 'estimate', 'withoutMs', 'withMs', 'gainMs', 'addedAgentMs']);
    expect(decisionDetail(decision)).toBe(decisionDetail(recruited));
    expect(checkedDecision(event(DECISION, decision))).toEqual(decision);
    expect(outcomeDetail(merged)).toBe('{"version":1,"result":"merged","elapsedMs":600000}');
    expect(checkedOutcome(event(OUTCOME, outcome))).toEqual(outcome);
  });

  const wrong = {
    version: [2, '1', null], link: ['private', {}, { ...link, private: 1 }, { ...link, workflowRunId: 'private' }, { ...link, stepIndex: 33 }, { ...link, attempt: 0 }],
    round: [0, 1.5, '1', null], action: ['private', null], code: ['private', null, 'no_gain'], config: [null, 'Private name', ''],
    pieceId: ['private', null], memberId: ['private', null], requestDigest: ['private', null], boardDigest: ['private', null],
    estimate: [null, 'private', { ...estimate, startupMs: -1 }], withoutMs: [-1, 1.5, '1', null], withMs: [-1, null], gainMs: [1, '1', null], addedAgentMs: [-1, 0.5, null],
  };
  it.each(Object.entries(wrong).flatMap(([field, values]) => values.map(value => [field, value])))('refuses a decision with %s %j', (field, value) => {
    const named = new RegExp(`^events row 7: staffing_decision (?!.*private).*${field === 'link' ? '(link|workflow)' : field}`, 'i');
    expect(() => checkedDecision(event(DECISION, { ...decision, [field]: value }))).toThrow(named);
    expect(() => decisionDetail({ ...recruited, [field]: value })).toThrow(TypeError);
  });

  it.each(Object.keys(wrong))('refuses a decision without %s', field => {
    const { [field]: _gone, ...rest } = decision;
    expect(() => checkedDecision(event(DECISION, rest))).toThrow(new RegExp(`^events row 7: staffing_decision .*${field}`));
  });

  it.each([
    ['recruit without a gain', { ...recruited, withMs: 840_000, gainMs: 0 }, /gainMs/],
    ['wake without a gain', { ...woken, withMs: 840_001, gainMs: -1 }, /gainMs/],
    ['no_gain with a gain', { ...recruited, action: 'keep', code: 'no_gain', memberId: null }, /gainMs/],
    ['recruit without a projection', { ...recruited, ...nothing }, /gainMs/],
    ['no_gain with half a projection', { ...kept, withMs: null, gainMs: null }, /withMs/],
    ['keep with a member', { ...kept, memberId: 'm2' }, /memberId/],
    ['keep with a code of recruit', { ...kept, code: 'gain' }, /code/],
    ['attach with a projection', { ...attached, withoutMs: 2, withMs: 1, gainMs: 1, addedAgentMs: 0 }, /withoutMs/],
    ['attach with an estimate', { ...attached, estimate }, /estimate/],
  ])('refuses %s', (_name, fields, message) => {
    expect(() => decisionDetail(fields)).toThrow(message);
  });

  it('keeps an attachment to a piece nobody holds, and a refusal by a limit with its projection', () => {
    expect(JSON.parse(decisionDetail({ ...attached, memberId: null })).memberId).toBeNull();
    expect(JSON.parse(decisionDetail({ ...recruited, action: 'keep', code: 'total_limit', memberId: null })).gainMs).toBe(300_000);
  });

  it('keeps a no_gain whose finish could not be projected', () => {
    expect(JSON.parse(decisionDetail({ ...kept, ...nothing }))).toMatchObject({ code: 'no_gain', ...nothing });
  });

  it.each([
    ['version', 2], ['result', 'private'], ['result', null], ['elapsedMs', -1], ['elapsedMs', 0.5], ['elapsedMs', null], ['elapsedMs', '1'],
  ])('refuses an outcome with %s %j', (field, value) => {
    expect(() => checkedOutcome(event(OUTCOME, { ...outcome, [field]: value }))).toThrow(new RegExp(`^events row 7: staffing_outcome (?!.*private).*${field}`));
    expect(() => outcomeDetail({ ...merged, [field]: value })).toThrow(field);
  });

  it.each(['version', 'result', 'elapsedMs'])('refuses an outcome without %s', field => {
    const { [field]: _gone, ...rest } = outcome;
    expect(() => checkedOutcome(event(OUTCOME, rest))).toThrow(new RegExp(`^events row 7: staffing_outcome .*${field}`));
  });

  it.each([[DECISION, checkedDecision, decision], [OUTCOME, checkedOutcome, outcome]])('refuses a %s with another field, shape, actor or subject', (kind, check, detail) => {
    const label = `events row 7: ${kind}`;
    expect(() => check(event(kind, { ...detail, private: 'private' }))).toThrow(`${label} detail must have no other fields`);
    for (const shape of [null, [], 'private', 1]) expect(() => check(event(kind, shape))).toThrow(`${label} detail must be an object`);
    expect(() => check(event(kind, detail, { actor: 'owner' }))).toThrow(`${label} actor`);
    for (const subject of ['', 'D0', 'P1', 'D1\n']) expect(() => check(event(kind, detail, { subject }))).toThrow(`${label} subject`);
  });

  it('refuses a decision that recruits or wakes its own requester', () => {
    expect(() => checkedDecision(event(DECISION, { ...decision, memberId: 'm1' }))).toThrow(/^events row 7: staffing_decision memberId/);
  });

  // The largest estimate the rules allow, with text that doubles in JSON.
  const many = Array.from({ length: 30 }, (_, index) => `P${970 + index}`);
  const largest = {
    basis: { kind: 'comparable', evidence: '"'.repeat(300) }, work: many.map(piece => ({ piece, ms: 86_400_000 })),
    startupMs: 86_400_000, briefingMs: 86_400_000, integrationMs: 86_400_000, verificationMs: 86_400_000,
    exclusive: Array.from({ length: 10 }, (_, index) => ({ resource: String(index).padStart(40, '"'), pieces: many })),
    output: '"'.repeat(200), stop: '\\'.repeat(200),
  };
  const huge = { ...recruited, config: 'c'.repeat(32), pieceId: 'P999', memberId: 'm32', estimate: largest,
    withoutMs: 9e15, withMs: 1e15, gainMs: 8e15, addedAgentMs: 345_600_000 };

  it('stores the largest estimate, and a full page of them stays below what CodeDeck reads', () => {
    open();
    expect(decisionDetail(huge).length).toBeGreaterThan(5000);
    for (let index = 1; index <= 100; index += 1) decide(`D${index}`, huge);
    const page = read();
    expect(page.data).toHaveLength(100);
    expect(page.data[99].estimate).toEqual(largest);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });

  it('says so when a decision is too long to be stored', () => {
    const long = Array.from({ length: 30 }, (_, index) => `P${10 ** 14 + index}`);
    const estimateOf = { ...largest, work: long.map(piece => ({ piece, ms: 1 })), exclusive: largest.exclusive.map(one => ({ ...one, pieces: long })) };
    expect(() => decisionDetail({ ...huge, estimate: estimateOf })).toThrow('staffing_decision detail must not exceed 6500 characters');
  });

  it('gives the longer limit to these two kinds only', () => {
    open();
    expect(() => put('claim', 'P1', 'x'.repeat(2001))).toThrow(/detail must not exceed 2000 characters/);
  });
});
