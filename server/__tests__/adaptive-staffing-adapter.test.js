/** Staffing decisions as CodeDeck reads them from the crew program: `codedeck-crew staffing`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCrewStaffingPage } from '../../shared/crew-performance.mjs';
import { createCrewSettings } from '../crew-settings.js';

const PROGRAM = fileURLToPath(new URL('../../crew/bin/codedeck-crew.mjs', import.meta.url));
const workflowRunId = '771de605-479e-4f8c-a836-392495423411';
const boardId = '00000000-0000-4000-8000-000000000061';
const asOf = '2026-01-05T09:00:00.000Z';
const request = { workflowRunId, afterSeq: 4, size: 2 };
const estimate = {
  basis: { kind: 'comparable', evidence: 'an invented earlier piece of this size' },
  work: [{ piece: 'P1', ms: 480_000 }, { piece: 'P2', ms: 360_000 }],
  startupMs: 60_000, briefingMs: 60_000, integrationMs: 60_000, verificationMs: 0,
  exclusive: [{ resource: 'the test database', pieces: ['P1', 'P2'] }], output: 'the finished form', stop: 'the form test passes',
};
const decided = {
  seq: 5, at: asOf, phase: 'decided', crewRunId: boardId, workflowRunId, stepIndex: 1, attempt: 1, round: 1, decisionId: 'D1', requester: 'm1',
  action: 'recruit', code: 'gain', config: 'builder', pieceId: 'P2', memberId: 'm2', estimate,
  withoutMs: 840_000, withMs: 540_000, gainMs: 300_000, addedAgentMs: 180_000, result: null, elapsedMs: null,
};
const observed = { ...decided, seq: 7, phase: 'observed', result: 'merged', elapsedMs: 600_000 };
const nothing = { withoutMs: null, withMs: null, gainMs: null, addedAgentMs: null };
const kept = { ...decided, action: 'keep', code: 'no_basis', memberId: null, estimate: null, ...nothing };
const attached = { ...kept, action: 'attach', code: 'related_piece', config: null, memberId: 'm1' };
const page = (data = [decided, observed], extra = {}) => ({ asOf, afterSeq: 4, throughSeq: 9, hasMore: false, data, ...extra });
const read = (data, extra) => validateCrewStaffingPage(page(data, extra), request);
const answering = reply => vi.fn((_file, _args, _options, callback) => {
  callback(null, JSON.stringify(reply), '');
  return { stdin: { on() {}, end() {} } };
});
const named = ({ crewRunId, ...row }) => ({ ...row, boardId: crewRunId });

describe('adaptive-staffing: the page the adapter accepts', () => {
  it('asks the program for one page and returns only the public fields', async () => {
    const execFile = answering(page([{ ...decided, secret: 'x' }, observed], { extra: 1 }));
    expect(await createCrewSettings({ execFile }).staffing({ ...request, secret: 'x' })).toEqual(page([named(decided), named(observed)]));
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['staffing', JSON.stringify(request)]);
  });

  it('keeps the service requester on the decision and its observed outcome', () => {
    const rows = [decided, observed].map(row => ({ ...row, requester: 'service' }));
    expect(read(rows).data).toEqual(rows.map(named));
  });

  it.each([decided, observed])('restricts the service identity to the requester of a $phase row', row => {
    for (const requester of ['Service', 'service-1', null]) {
      expect(() => read([{ ...row, requester }])).toThrow('data[0].requester');
    }
    expect(() => read([{ ...row, memberId: 'service' }])).toThrow('data[0].memberId');
  });

  it('accepts a wake, a refusal with and without a projection, an attachment and an empty page', () => {
    const rows = [
      { ...decided, action: 'wake', code: 'idle_peer' }, kept, { ...decided, action: 'keep', code: 'no_gain', memberId: null, withMs: 840_001, gainMs: -1 },
      { ...decided, action: 'keep', code: 'no_gain', memberId: null, ...nothing },
      { ...decided, requester: 'service', action: 'keep', code: 'usage_limit', memberId: null },
      { ...decided, action: 'keep', code: 'active_limit', memberId: null }, attached, { ...attached, memberId: null },
      { ...decided, estimate: { ...estimate, basis: { kind: 'judgement', evidence: 'x' }, exclusive: [] } },
      { ...kept, estimate: { ...estimate, basis: { kind: 'unknown', evidence: null } } },
    ];
    for (const row of rows) expect(read([row]).data).toEqual([named(row)]);
    expect(read([], { throughSeq: 4 }).data).toEqual([]);
  });

  it.each([
    [{ ...request, workflowRunId: 'x' }], [{ ...request, afterSeq: -1 }], [{ ...request, afterSeq: 1.5 }],
    [{ ...request, size: 0 }], [{ ...request, size: 101 }], [null],
  ])('refuses the query %j before starting a program', async query => {
    const execFile = vi.fn();
    await expect(createCrewSettings({ execFile }).staffing(query)).rejects.toThrow(/crew staffing/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ['asOf', { asOf: 'now' }], ['afterSeq', { afterSeq: 3 }], ['throughSeq', { throughSeq: 3 }], ['hasMore', { hasMore: 'no' }],
    ['data', { data: null }], ['data', { data: [], hasMore: true }], ['data', { data: [decided, observed, observed] }],
  ])('rejects a page with a bad %s', (field, extra) => {
    expect(() => read(undefined, extra)).toThrow(`staffing ${field}`);
  });

  it('requires ascending numbers, and each phase of a decision once', () => {
    expect(() => read([observed, decided])).toThrow('data[1].seq');
    expect(() => read([decided, { ...decided, seq: 6 }])).toThrow('data[1].decisionId');
    expect(read([decided, { ...decided, seq: 6, crewRunId: workflowRunId }]).data).toHaveLength(2);
    expect(() => read([null])).toThrow('data[0]');
  });

  it.each([
    ['seq', 4], ['seq', 10], ['at', 'now'], ['phase', 'x'], ['crewRunId', 'x'], ['workflowRunId', boardId], ['stepIndex', null], ['stepIndex', 33],
    ['attempt', 0], ['round', 0], ['decisionId', 'x'], ['decisionId', 'D0'], ['requester', 'x'], ['action', 'x'], ['code', 'x'], ['code', 'no_gain'],
    ['config', null], ['config', 'Not One'], ['pieceId', 'x'], ['memberId', null], ['memberId', 'x'], ['memberId', 'm1'], ['estimate', null], ['estimate', 'x'],
    ['withoutMs', -1], ['withoutMs', null], ['withMs', 1.5], ['gainMs', 1], ['gainMs', null], ['addedAgentMs', -1], ['addedAgentMs', null],
    ['result', null], ['result', 'x'], ['elapsedMs', null], ['elapsedMs', -1],
  ])('rejects an observed row with %s %j', (field, value) => {
    expect(() => read([{ ...observed, [field]: value }])).toThrow(`data[0].${field}`);
  });

  it.each(Object.keys(observed))('rejects a row without %s', field => {
    const { [field]: _gone, ...rest } = observed;
    expect(() => read([rest])).toThrow(`data[0].${field}`);
  });

  it.each([['result', 'merged'], ['elapsedMs', 1]])('rejects a decided row with %s', (field, value) => {
    expect(() => read([{ ...decided, [field]: value }])).toThrow(`data[0].${field}`);
  });

  it.each([
    ['action', { ...observed, action: 'keep', code: 'no_gain', memberId: null, withMs: 840_000, gainMs: 0 }],
    ['gainMs', { ...decided, withMs: 840_000, gainMs: 0 }],
    ['gainMs', { ...decided, action: 'keep', code: 'no_gain', memberId: null }],
    ['memberId', { ...kept, memberId: 'm2' }],
    ['estimate', { ...attached, estimate }],
    ['withoutMs', { ...attached, withoutMs: 2, withMs: 1, gainMs: 1, addedAgentMs: 0 }],
  ])('rejects a row whose %s does not fit its action', (field, row) => {
    expect(() => read([row])).toThrow(`data[0].${field}`);
  });

  const over = '.'.repeat(301);
  it.each([
    ['basis', null], ['basis.kind', { ...estimate.basis, kind: 'x' }], ['basis.evidence', { kind: 'unknown', evidence: 'x' }], ['basis.evidence', { kind: 'judgement', evidence: null }],
    ['basis.evidence', { kind: 'judgement', evidence: over }], ['basis.evidence', { kind: 'judgement', evidence: 'a\nb' }],
    ['work', null], ['work', []], ['work', Array.from({ length: 31 }, (_, index) => ({ piece: `P${index + 1}`, ms: 1 }))], ['work', [estimate.work[0], estimate.work[0]]],
    ['work[0]', [null]], ['work[0].piece', [{ piece: 'x', ms: 1 }]], ['work[0].ms', [{ piece: 'P1', ms: 0 }]], ['work[0].ms', [{ piece: 'P1', ms: 86_400_001 }]],
    ['startupMs', -1], ['briefingMs', 0.5], ['integrationMs', null], ['verificationMs', 86_400_001],
    ['exclusive', null], ['exclusive', Array(11).fill(estimate.exclusive[0])], ['exclusive[0]', [null]], ['exclusive[0].resource', [{ resource: '', pieces: ['P1', 'P2'] }]],
    ['exclusive[0].pieces', [{ resource: 'x', pieces: ['P1'] }]], ['exclusive[0].pieces', [{ resource: 'x', pieces: ['P1', 'P1'] }]], ['exclusive[0].pieces', [{ resource: 'x', pieces: ['P1', 'x'] }]],
    ['output', ''], ['output', over], ['stop', null], ['stop', 'a\tb'],
  ])('rejects an estimate with a bad %s', (field, value) => {
    const key = field.split(/[.[]/)[0];
    expect(() => read([{ ...decided, estimate: { ...estimate, [key]: value } }])).toThrow(`data[0].estimate.${field}`);
  });

  it.each(Object.keys(estimate))('rejects an estimate without %s, and drops a field it does not know', field => {
    const { [field]: _gone, ...rest } = estimate;
    expect(() => read([{ ...decided, estimate: rest }])).toThrow(`data[0].estimate.${field}`);
    expect(read([{ ...decided, estimate: { ...estimate, secret: 'x' } }]).data[0].estimate).toEqual(estimate);
  });
});

describe('adaptive-staffing: the program behind the adapter', () => {
  let home;
  beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'staffing-adapter-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const env = () => ({ HOME: home, PATH: '/usr/bin:/bin' });
  const program = source => {
    const file = path.join(home, 'program.mjs');
    writeFileSync(file, source);
    return file;
  };

  it('reads an empty page from the real program where no crew has run', async () => {
    expect(await createCrewSettings({ env: env() }).staffing(request)).toEqual({ asOf: expect.any(String), afterSeq: 4, throughSeq: 4, hasMore: false, data: [] });
  });

  it('passes on why the program refused, and ends one that does not answer', async () => {
    const refusing = program("process.stderr.write('codedeck-crew: events row 7: staffing_decision detail must be JSON\\n'); process.exitCode = 1;");
    await expect(createCrewSettings({ program: refusing, env: env() }).staffing(request)).rejects.toThrow(/program failed: .*events row 7/);
    const silent = program('setInterval(() => {}, 1000);');
    await expect(createCrewSettings({ program: silent, env: env(), timeoutMs: 300 }).staffing(request)).rejects.toThrow(/program failed/);
  });

  it('fails clearly with an older program, whose other commands keep working', async () => {
    const saved = {
      staffing: 'self', members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: null, count: 1 }], reporter: 'builder', skipPermissions: true,
      limits: { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null },
    };
    const older = program(`import { spawnSync } from 'node:child_process';
      if (process.argv[2] === 'staffing') { process.stderr.write('codedeck-crew: unknown command "staffing". Available: activity\\n'); process.exit(1); }
      const { stdout, stderr, status } = spawnSync(process.execPath, [${JSON.stringify(PROGRAM)}, ...process.argv.slice(2)], { stdio: ['inherit', 'pipe', 'pipe'] });
      process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = status;`);
    const settings = createCrewSettings({ program: older, env: env() });
    await expect(settings.staffing(request)).rejects.toThrow(/program failed: .*unknown command "staffing"/);
    await settings.save({ enabled: true, profiles: { small: saved }, revision: null });
    expect((await settings.read()).profiles.small).toMatchObject({ staffing: 'self' });
    expect((await settings.activity(request)).data).toEqual([]);
    const agents = [{ launchCommand: 'codedeck-crew run --profile small' }];
    expect(await settings.adaptiveAgent({ host: 'local', agents, intent: 'deliver' })).toMatchObject({ profile: { name: 'small', limits: saved.limits } });
  });
});
