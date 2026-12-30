/** Repair recovery records of the board journal, the brief line and the page the host reads. */
import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { insert, readRows, RECOVERY_KINDS } from '../src/board/rows.js';
import { scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';

const workflowRunId = '00000000-0000-4000-8000-000000000065';
const otherRunId = '00000000-0000-4000-8000-000000000066';
const objectiveId = '00000000-0000-4000-8000-000000000067';
const operationId = '00000000-0000-4000-8000-000000000068';
const at = '2026-01-05T09:00:00.000Z';
const link = { workflowRunId, stepIndex: 1, attempt: 2 };
const query = { workflowRunId, afterSeq: 0, size: 100 };
const sha = 'a'.repeat(64);
const chain = {
  key: 'session.fresh', risk: null, episode: 1, reopens: null, source: 'verify', originalOwner: null, used: 0,
  priorFailed: [{ stage: 'repair', approach: 'Guard the empty input' }],
};
const diagnosis = {
  digest: sha, missed: 'The late write', approach: 'Check before each write', why: 'The first check ran too early',
  callers: 'save and publish', regressions: [{ case: 'changed during the last wait', test: 'refuses a stale session' }],
};
const answer = { questionId: 'Q1', generation: 1, operationId, answer: 'Try the other store', via: 'host' };

// [kind, subject, actor, body]
const cases = [
  ['repair_chain', 'R1', 'service', chain],
  ['repair_link', 'R1', 'service', { type: 'alias', value: 'session.current' }],
  ['repair_example', 'R1', 'service', { name: 'changed while awaiting read', outcome: 'fail', evidence: 'verify:note' }],
  ['repair_attempt', 'R1', 'service', { n: 1, stage: 'repair', assignee: 'm1', replaces: null, pieces: ['P1'] }],
  ['repair_diagnosis', 'R1', 'm1', diagnosis],
  ['repair_outcome', 'R1', 'm1', { n: 1, result: 'unable', evidence: 'unable:P1:1', reason: 'No safe test' }],
  ['repair_uncertain', 'R1', 'service', { candidates: ['R1'] }],
  ['repair_reconciled', 'R1', 'm1', { sameAs: null, reason: 'A different rule' }],
  ['repair_pending', 'R1', 'service', { stage: 'specialist', shortfall: 'total', questionId: null }],
  ['repair_hold', 'R1', 'service', {
    generation: 1, reason: 'specialist_failed', questionId: 'Q1', question: 'Repair blocked: what next?', options: ['Stop', 'Retry'],
    remaining: ['changed while awaiting read'], attempts: 3,
  }],
  ['repair_answer', 'R1', 'owner', answer],
  ['recovery_scope', 'board', 'service', { ready: 1, held: 2, holds: [{ ruleId: 'R1', pieces: ['P1'], dependants: ['P2'], free: ['P3'] }] }],
];
const readyCase = ['ready_scope', 'board', 'service', {
  waiting: 'answers', asked: ['Q1'], total: 1, items: [{ id: 'T1', text: 'Carton', state: 'held', questionIds: ['Q1'], ruleIds: [], after: [] }],
  budget: { minutesUsed: 3, minutesLimit: 60, tokensUsed: 10, tokensLimit: null, unknownTurns: 0 },
}];
const records = () => import('../src/board/recovery-records.js');
const event = (kind, subject, actor, value) => ({ id: 7, run_id: workflowRunId, at, kind, actor, subject, detail: JSON.stringify(value) });
const fieldsOf = body => ({ link, round: 1, ...body });

describe('recovery journal records', () => {
  it('are the board kinds, one schema each', async () => {
    expect([...RECOVERY_KINDS].sort()).toEqual(cases.map(row => row[0]).sort());
    expect((await records()).KINDS).toEqual(RECOVERY_KINDS);
  });

  it.each([...cases, readyCase])('round-trips %s and rejects every missing, malformed or unknown field on write and read', async (kind, subject, actor, body) => {
    const { detailOf, checkedRecord } = await records();
    const fields = fieldsOf(body);
    const stored = { version: 1, ...fields };
    expect(JSON.parse(detailOf(kind, fields))).toEqual(stored);
    expect(checkedRecord(event(kind, subject, actor, stored))).toEqual(stored);
    for (const field of Object.keys(fields)) {
      const { [field]: _removed, ...missing } = fields;
      for (const invalid of [missing, { ...fields, [field]: true }]) {
        expect(() => detailOf(kind, invalid), `${kind}.${field}`).toThrow();
        expect(() => checkedRecord(event(kind, subject, actor, { version: 1, ...invalid }))).toThrow();
      }
    }
    expect(() => detailOf(kind, { ...fields, version: 2 })).toThrow(/version/);
    expect(() => checkedRecord(event(kind, subject, actor, fields))).toThrow(/version/);
    expect(() => detailOf(kind, { ...fields, unknown: 1 })).toThrow(/unexpected/);
    expect(() => checkedRecord(event(kind, 'P1', actor, stored))).toThrow(/subject/);
    expect(() => checkedRecord(event(kind, subject, 'nobody', stored))).toThrow(/actor/);
  });

  it.each([
    ['repair_answer', 'service'], ['repair_answer', 'm1'], ['repair_chain', 'owner'],
    ['repair_diagnosis', 'service'], ['repair_reconciled', 'service'], ['recovery_scope', 'm1'],
  ])('refuses %s written by %s', async (kind, actor) => {
    const { checkedRecord } = await records();
    const [, subject, , body] = cases.find(row => row[0] === kind);
    expect(() => checkedRecord(event(kind, subject, actor, { version: 1, ...fieldsOf(body) }))).toThrow(/actor/);
  });

  it.each([
    ['repair_chain', { used: 4 }], ['repair_chain', { episode: 0 }], ['repair_chain', { key: 'two\nlines' }],
    ['repair_chain', { priorFailed: [{ stage: 'repair' }] }], ['repair_chain', { priorFailed: [{ stage: 'owner', approach: 'x'.repeat(501) }] }],
    ['repair_link', { type: 'check', value: 'has space' }], ['repair_link', { type: 'issue', value: 'T1' }], ['repair_link', { type: 'piece', value: 'R1' }],
    ['repair_attempt', { stage: 'fourth' }], ['repair_attempt', { pieces: ['P1', 'P1'] }],
    ['repair_diagnosis', { regressions: [] }], ['repair_diagnosis', { digest: 'abc' }],
    ['repair_diagnosis', { regressions: [{ case: 'one', test: 'a' }, { case: 'one', test: 'b' }] }],
    ['repair_outcome', { result: 'passed' }], ['repair_uncertain', { candidates: [] }], ['repair_uncertain', { candidates: ['P1'] }],
    ['repair_pending', { shortfall: 'money' }], ['repair_hold', { generation: 0 }], ['repair_hold', { questionId: 'N1' }],
    ['repair_hold', { attempts: -1 }], ['repair_hold', { attempts: [] }], ['repair_outcome', { reason: 'x'.repeat(1001) }],
    ['repair_answer', { via: 'mail' }], ['repair_answer', { operationId: 'once' }], ['repair_answer', { answer: 'x'.repeat(2001) }],
    ['recovery_scope', { ready: -1 }], ['recovery_scope', { holds: [{ ruleId: 'R1', pieces: [], dependants: [] }] }],
  ])('bounds %s %j', async (kind, change) => {
    const { detailOf } = await records();
    const [, , , body] = cases.find(row => row[0] === kind);
    expect(() => detailOf(kind, fieldsOf({ ...body, ...change }))).toThrow();
  });

  it('takes a reason of 1000 characters', async () => {
    const { detailOf, validateUnable, validateReconcile } = await records();
    const reason = 'x'.repeat(1000);
    expect(detailOf('repair_outcome', fieldsOf({ n: 1, result: 'unable', evidence: 'unable:P5:2', reason }))).toContain(reason);
    expect(validateUnable({ reason, evidence: 'no suite' })).toBeTruthy();
    expect(validateReconcile({ rule: 'R1', sameAs: null, reason })).toBeTruthy();
  });

  it('keeps a detail within 6500 characters', async () => {
    const { detailOf } = await records();
    const long = '"'.repeat(1000);
    const regressions = Array.from({ length: 6 }, (_, index) => ({ case: `case ${index}`, test: '"'.repeat(200) }));
    expect(() => detailOf('repair_diagnosis', fieldsOf({ ...diagnosis, missed: long, why: long, callers: long, regressions }))).toThrow(/6500/);
  });
});

const line = {
  version: 1, workflowRunId, objectiveId, stepIndex: 2, attempt: 3, verified: ['session.old'],
  rules: [{
    key: 'A stale session never publishes', checkIds: ['T1', 'ui:save'], issueIds: [sha], risk: null,
    cases: [{ name: 'changed while awaiting read', outcome: 'fail' }, { name: 'unchanged', outcome: 'pass' }],
    prior: { episode: 1, used: 2, failed: [{ stage: 'repair', approach: 'Guard the empty input' }] },
  }],
};

describe('REPAIR_RECOVERY line', () => {
  it('takes the full reason and every case that later attempts add to a rule', async () => {
    const { detailOf, validateRecoveryLine } = await records();
    const many = Array.from({ length: 30 }, (_, index) => ({ name: `case ${index}`, outcome: 'fail' }));
    const whole = { ...line, rules: [{ ...line.rules[0], risk: 'r'.repeat(1000), cases: many }] };
    expect(validateRecoveryLine(whole)).toEqual(whole);
    const regressions = many.map(({ name }) => ({ case: name, test: `keeps ${name}` }));
    expect(JSON.parse(detailOf('repair_diagnosis', fieldsOf({ ...diagnosis, regressions }))).regressions).toHaveLength(30);
    expect(() => validateRecoveryLine({ ...line, rules: [{ ...line.rules[0], risk: 'r'.repeat(1001) }] })).toThrow(/risk/);
  });

  it('accepts a whole line, with and without prior work, cases or rules', async () => {
    const { validateRecoveryLine } = await records();
    expect(validateRecoveryLine(line)).toBe(line);
    const bare = { ...line, rules: [{ ...line.rules[0], checkIds: [], issueIds: [], cases: [], prior: null }], verified: [] };
    expect(validateRecoveryLine(bare)).toBe(bare);
    expect(validateRecoveryLine({ ...line, rules: [] })).toBeTruthy();
  });

  it('refuses every missing, malformed or unknown field at every level', async () => {
    const { validateRecoveryLine } = await records();
    const levels = [
      value => value, value => value.rules[0], value => value.rules[0].cases[0], value => value.rules[0].prior, value => value.rules[0].prior.failed[0],
    ];
    for (const at_ of levels) {
      for (const field of Object.keys(at_(line))) {
        for (const spoil of [object => { delete object[field]; }, object => { object[field] = true; }]) {
          const copy = structuredClone(line);
          spoil(at_(copy));
          expect(() => validateRecoveryLine(copy), field).toThrow(TypeError);
        }
      }
      const copy = structuredClone(line);
      at_(copy).surprise = 1;
      expect(() => validateRecoveryLine(copy)).toThrow(/unexpected/);
    }
    for (const value of [null, [], 'line']) expect(() => validateRecoveryLine(value)).toThrow(TypeError);
  });

  it('refuses a rule, issue or verified key named twice', async () => {
    const { validateRecoveryLine } = await records();
    expect(() => validateRecoveryLine({ ...line, rules: [line.rules[0], line.rules[0]] })).toThrow(/rules/);
    expect(() => validateRecoveryLine({ ...line, verified: ['a', 'a'] })).toThrow(/verified/);
    expect(() => validateRecoveryLine({ ...line, rules: [{ ...line.rules[0], issueIds: [sha, sha] }] })).toThrow(/issueIds/);
  });
});

let run;
afterEach(() => { run?.close(); run = undefined; });

function put(kind, subject, actor, body, scope = link) {
  insert(run.db, 'events', {
    run_id: run.runId, kind, subject, actor, at, detail: JSON.stringify({ version: 1, link: scope, round: 1, ...body }),
  });
  return readRows(run.db, 'events').at(-1).id;
}

describe('recovery page', () => {
  const read = async (changes = {}) => (await import('../src/recovery-page.js')).recoveryPage(run.home, { ...query, ...changes });

  it('pages the asked workflow only, in order, also through the program', async () => {
    run = scriptedRun();
    const first = put('repair_chain', 'R1', 'service', chain);
    put('repair_link', 'R1', 'service', { type: 'alias', value: 'unlinked' }, null);
    put('repair_link', 'R1', 'service', { type: 'alias', value: 'elsewhere' }, { ...link, workflowRunId: otherRunId });
    const last = put('repair_attempt', 'R1', 'service', cases[3][3]);
    const page = await read({ size: 1 });
    expect(page).toMatchObject({
      afterSeq: 0, throughSeq: first, hasMore: true,
      data: [{ seq: first, at, kind: 'repair_chain', subject: 'R1', actor: 'service', crewRunId: run.runId, ...link, round: 1, body: chain }],
    });
    expect(Object.keys(page.data[0].body).sort()).toEqual(Object.keys(chain).sort());
    expect(await read({ afterSeq: first })).toMatchObject({ throughSeq: last, hasMore: false, data: [{ seq: last, kind: 'repair_attempt' }] });
    expect(await read({ afterSeq: last })).toMatchObject({ throughSeq: last, hasMore: false, data: [] });
    symlinkSync(run.home, `${run.folder.root}/.codedeck-crew`);
    const result = spawnSync(process.execPath, [BIN, 'recovery', JSON.stringify(query)], { env: { ...process.env, HOME: run.folder.root }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).data.map(row => row.seq)).toEqual([first, last]);
  });

  it('answers an empty page on a machine where no crew ran', async () => {
    const { recoveryPage } = await import('../src/recovery-page.js');
    expect(recoveryPage('/nonexistent/crew-home', query)).toMatchObject({ data: [], hasMore: false, throughSeq: 0 });
  });

  it.each([
    ['a relative home', 'crew', query],
    ['no query', '/srv/crew', null],
    ['a bad workflow', '/srv/crew', { ...query, workflowRunId: 'run' }],
    ['a negative position', '/srv/crew', { ...query, afterSeq: -1 }],
    ['too large a page', '/srv/crew', { ...query, size: 101 }],
    ['another field', '/srv/crew', { ...query, run: 'x' }],
  ])('refuses %s', async (_name, home, given) => {
    const { recoveryPage } = await import('../src/recovery-page.js');
    expect(() => recoveryPage(home, given)).toThrow(TypeError);
  });

  it.each([
    ['repair_link', 'R1', 'service', { type: 'alias', value: 'a' }],
    ['repair_answer', 'R1', 'owner', answer],
    ['repair_chain', 'R2', 'service', { ...chain, reopens: 'R9' }],
    ['repair_uncertain', 'R2', 'service', { candidates: ['R9'] }],
    ['repair_reconciled', 'R2', 'm1', { sameAs: 'R9', reason: 'The same rule' }],
    ['recovery_scope', 'board', 'service', { ready: 0, held: 1, holds: [{ ruleId: 'R9', pieces: ['P1'], dependants: [], free: [] }] }],
  ])('refuses %s %s whose chain is missing', async (kind, subject, actor, body) => {
    run = scriptedRun();
    if (subject === 'R2') put('repair_chain', 'R2', 'service', chain);
    put(kind, subject, actor, body);
    await expect(read()).rejects.toThrow(/chain/);
  });

  it('refuses a corrupt row of the asked workflow, and one whose workflow cannot be told', async () => {
    run = scriptedRun();
    put('repair_chain', 'R1', 'service', { ...chain, used: 9 });
    await expect(read()).rejects.toThrow(/used/);
    run.db.prepare('UPDATE events SET detail = ? WHERE kind = ?').run('{broken', 'repair_chain');
    await expect(read()).rejects.toThrow(/JSON/);
  });
});
