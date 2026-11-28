import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EvalApiError,
  createEvalCase,
  createEvalCaseDraft,
  deleteEvalCase,
  getEvalRun,
  listEvalCases,
  listEvalRuns,
  parseEvalCase,
  parseEvalRun,
  parseEvalValidation,
  setEvalCaseState,
  updateEvalCase,
  validateEvalCase,
} from '../evalsApi';

const ID = '7a000000-0000-4000-8000-000000000001';
const COMMIT = 'a'.repeat(40);
const check = (overrides = {}) => ({
  id: 'value-check', label: 'value is two', command: 'test 1 = 1', patch: false,
  expect: 'pass', before: 'fail', required: true, timeoutSec: 60, ...overrides,
});
const manifest = (overrides = {}) => ({
  sourceCommit: COMMIT, seed: null, seedCommitted: false, solution: null, prompt: 'Do it.',
  readOnly: false, progressFile: null, notes: [], setup: false, checks: [check()],
  ticks: [], signal: null, hiddenCommit: COMMIT, hiddenPaths: [], referenceSec: 60, timeLimitSec: 120,
  ...overrides,
});
const evaluation = (overrides = {}) => ({
  id: ID, name: 'Value case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api',
  state: 'draft', revision: 1, manifest: manifest(), files: [], validation: null,
  createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z', ...overrides,
});
const reply = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body });
afterEach(() => vi.unstubAllGlobals());

describe('case draft response', () => {
  const draft = {
    role: 'Reviewer', kind: 'reviewer', project: 'shop', repository: 'api', prompt: 'Review the change.',
    readOnly: true, progressFile: null, referenceSec: 13, timeLimitSec: 600, sourceCommit: COMMIT,
    notes: [{ name: '01-develop.md', content: 'Previous work' }], setup: true,
  };
  const input = { runId: ID, stepIndex: 2, attempt: 1 };
  it('posts the chosen attempt and passes only draft fields into the form', async () => {
    const fetch = vi.fn().mockResolvedValue(reply({
      ...draft, solution: 'unexpected', notes: [{ ...draft.notes[0], extra: true }],
    }));
    vi.stubGlobal('fetch', fetch);
    expect(await createEvalCaseDraft(input)).toEqual(draft);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/evals/case-drafts', expect.objectContaining({
      method: 'POST', body: JSON.stringify(input),
    }));
  });
  it.each([
    ['role', 'Assistant'], ['kind', 'tester'], ['project', ''], ['repository', null], ['prompt', 1],
    ['readOnly', 'true'], ['progressFile', false], ['referenceSec', 0], ['timeLimitSec', 599],
    ['sourceCommit', 'missing'], ['notes', 'content'], ['setup', false],
    ['notes[0].name', [{ name: '', content: 'text' }]],
    ['notes[0].content', [{ name: '01-develop.md', content: null }]],
  ])('rejects an invalid %s with the run identity', async (field, value) => {
    const responseField = field.startsWith('notes[') ? 'notes' : field;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ ...draft, [responseField]: value })));
    await expect(createEvalCaseDraft(input)).rejects.toThrow(`Invalid eval draft for run ${ID} field ${field}`);
  });
});

describe('parseEvalCase', () => {
  it('returns exactly the known fields', () => {
    expect(parseEvalCase({ ...evaluation(), surprise: true })).toEqual(evaluation());
  });

  it.each([
    ['id', 'nope'], ['name', ''], ['role', ''], ['kind', 'wizard'], ['project', ''],
    ['repository', ''], ['state', 'baking'], ['revision', 0],
    ['createdAt', 'yesterday'], ['updatedAt', null],
  ])('refuses an invalid %s (%j)', (field, value) => {
    expect(() => parseEvalCase(evaluation({ [field]: value }))).toThrow(new RegExp(`field ${field}`));
  });

  it('refuses a case with an invalid manifest or validation', () => {
    expect(() => parseEvalCase(evaluation({ manifest: { checks: [] } }))).toThrow(/field manifest/);
    expect(() => parseEvalCase(evaluation({ validation: { passed: true } }))).toThrow(/field validation/);
  });
});

describe('parseEvalValidation', () => {
  const record = (overrides = {}) => ({
    revision: 1, at: '2026-11-28T10:20:40.000Z', passed: true, before: [], after: null, problems: [], ...overrides,
  });
  it('accepts a sound record', () => {
    expect(parseEvalValidation(record())).toEqual(record());
  });
  it('keeps the timed-out record of each outcome', () => {
    const timed = record({ before: [{ checkId: 'c1', expected: 'fail', observed: 'fail', exitCode: null, ms: 5000, timedOut: true }] });
    expect(parseEvalValidation(timed).before).toEqual(timed.before);
    expect(() => parseEvalValidation(record({ before: [{ checkId: 'c1', expected: 'fail', observed: 'fail', exitCode: null, ms: 5000 }] }))).toThrow(/timedOut/);
  });
  it('refuses a record with a bad revision or problems', () => {
    expect(() => parseEvalValidation(record({ revision: 0 }))).toThrow(/field validation\.revision/);
    expect(() => parseEvalValidation(record({ problems: 'all good' }))).toThrow(/field validation\.problems/);
  });
});

describe('eval case requests', () => {
  it('lists cases with the list query', async () => {
    const fetchMock = vi.fn(async () => reply({ data: [evaluation()], page: { totalElements: 1, hasNextPage: false } }));
    vi.stubGlobal('fetch', fetchMock);
    const listed = await listEvalCases({ role: 'Developer' });
    expect(listed).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/role=Developer/);
  });

  it('creates a case and throws field errors on 400', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(
      { title: 'Validation Error', message: 'One or more fields failed validation.', errors: [{ field: 'name', message: 'Use 1–80 characters' }] },
      { ok: false, status: 400 },
    )));
    const failure = await createEvalCase({ name: '' }).catch((error) => error);
    expect(failure).toBeInstanceOf(EvalApiError);
    expect(failure.errors).toEqual([{ field: 'name', message: 'Use 1–80 characters' }]);
  });

  it('lists eval runs with the runs query', async () => {
    const run = {
      id: ID, batchId: ID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'failed', reason: 'check_failed', pipelineRunId: ID, activeMs: 61000,
      results: {
        signal: 'COMPLETE',
        checks: [{ checkId: 'value-check', expected: 'pass', observed: 'fail', exitCode: 1, ms: 12, timedOut: false, tail: 'not two' }],
        ticks: [{ task: 'Write the test', expected: 'unticked', actual: 'ticked' }],
      },
      startedAt: '2026-11-28T12:00:00.000Z', finishedAt: '2026-11-28T12:01:01.000Z',
    };
    const fetchMock = vi.fn(async (url) => (String(url).endsWith(`/runs/${ID}`)
      ? reply(run)
      : reply({ data: [run], page: { totalElements: 1, hasNextPage: false } })));
    vi.stubGlobal('fetch', fetchMock);
    const listed = await listEvalRuns({ caseId: ID });
    expect(listed).toEqual([run]);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/runs\?.*caseId=/);
    const single = await getEvalRun(ID);
    expect(single).toEqual(run);
    expect(fetchMock.mock.calls[1][0]).toMatch(new RegExp(`/runs/${ID}$`));
  });

  it.each([
    ['batchId', 'nope'], ['caseId', ''], ['state', 'baking'], ['ordinal', 0],
    ['reason', 'broke'], ['activeMs', -1], ['startedAt', 'yesterday'],
  ])('parseEvalRun refuses an invalid %s (%j)', (field, value) => {
    const run = {
      id: ID, batchId: ID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'passed', reason: null, pipelineRunId: null, activeMs: null, results: null,
      startedAt: null, finishedAt: null,
    };
    expect(() => parseEvalRun({ ...run, [field]: value })).toThrow(new RegExp(`field ${field}`));
  });

  it('parseEvalRun refuses a run with bad results', () => {
    const run = {
      id: ID, batchId: ID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'passed', reason: null, pipelineRunId: null, activeMs: 1,
      results: { signal: 'COMPLETE', checks: [{ checkId: 'c1' }], ticks: [] },
      startedAt: null, finishedAt: null,
    };
    expect(() => parseEvalRun(run)).toThrow(/results\.checks/);
    expect(() => parseEvalRun({ ...run, results: { signal: 'DONE', checks: [], ticks: [] } })).toThrow(/results\.signal/);
  });

  it('updates, changes state, validates and deletes', async () => {
    const record = { revision: 1, at: '2026-11-28T10:20:40.000Z', passed: true, before: [], after: null, problems: [] };
    const fetchMock = vi.fn(async (url, options) => (url.endsWith('/validations')
      ? reply(record)
      : reply(options?.method === 'DELETE' ? {} : evaluation({ revision: 2 }), { status: options?.method === 'DELETE' ? 204 : 200 })));
    vi.stubGlobal('fetch', fetchMock);
    expect((await updateEvalCase(ID, { name: 'Renamed', revision: 1 })).revision).toBe(2);
    expect((await setEvalCaseState(ID, { state: 'retired', revision: 1 })).revision).toBe(2);
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/state$/);
    await validateEvalCase(ID);
    expect(fetchMock.mock.calls[2][0]).toMatch(/\/validations$/);
    await deleteEvalCase(ID);
    expect(fetchMock.mock.calls[3][1].method).toBe('DELETE');
  });
});
