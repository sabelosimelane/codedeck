import { describe, expect, it } from 'vitest';
import {
  CASE_KINDS,
  CASE_STATES,
  EvalCaseError,
  normalizeManifest,
  validateCheck,
  validateCreateBody,
  validateManifest,
  validateValidationRecord,
} from '../../shared/eval-cases.mjs';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);

const check = (overrides = {}) => ({
  id: 'accounts-browser',
  label: 'Account lifecycle at both viewports',
  command: 'cd frontend && npx playwright test tests/accounts-page.spec.ts --workers=1',
  patch: false,
  expect: 'pass',
  before: 'fail',
  required: true,
  timeoutSec: 600,
  ...overrides,
});

const body = (overrides = {}) => ({
  name: 'Accounts page phase',
  role: 'Developer',
  kind: 'developer',
  project: 'shop',
  repository: 'api',
  sourceCommit: COMMIT_A,
  seed: null,
  seedCommitted: false,
  solution: { from: COMMIT_A, to: COMMIT_B },
  hidden: { commit: COMMIT_B, paths: ['frontend/tests/accounts-page.spec.ts'] },
  prompt: 'Read the todo file docs/todos/accounts.md and build the phase.',
  readOnly: false,
  progressFile: 'docs/todos/accounts.md',
  notes: [],
  setup: true,
  checks: [check()],
  checkPatches: {},
  ticks: [],
  signal: null,
  referenceSec: 1390,
  timeLimitSec: 2780,
  ...overrides,
});

const errorsFor = (fn) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EvalCaseError);
    return error.errors;
  }
  throw new Error('expected an EvalCaseError');
};

const fieldsOf = (fn) => errorsFor(fn).map((entry) => entry.field);

describe('validateCreateBody', () => {
  it('accepts the documented example body', () => {
    const value = validateCreateBody(body());
    expect(value.name).toBe('Accounts page phase');
    expect(value.checks).toHaveLength(1);
  });

  it('refuses a body that is not an object', () => {
    for (const bad of [null, [], 'x', 42]) {
      expect(fieldsOf(() => validateCreateBody(bad))).toContain('body');
    }
  });

  it('refuses an unknown top-level field', () => {
    expect(fieldsOf(() => validateCreateBody(body({ extra: 1 })))).toContain('extra');
  });

  it('reports every failed field at once', () => {
    const fields = fieldsOf(() => validateCreateBody(body({ name: '', kind: 'wizard', referenceSec: 0 })));
    expect(fields).toContain('name');
    expect(fields).toContain('kind');
    expect(fields).toContain('referenceSec');
  });

  it('checks the name at its boundaries', () => {
    expect(() => validateCreateBody(body({ name: 'a' }))).not.toThrow();
    expect(() => validateCreateBody(body({ name: 'x'.repeat(80) }))).not.toThrow();
    for (const name of ['', 'x'.repeat(81), null, 42]) {
      expect(fieldsOf(() => validateCreateBody(body({ name })))).toContain('name');
    }
  });

  it('checks the role and the kind enum', () => {
    expect(fieldsOf(() => validateCreateBody(body({ role: '' })))).toContain('role');
    expect(fieldsOf(() => validateCreateBody(body({ role: 'x'.repeat(33) })))).toContain('role');
    expect(fieldsOf(() => validateCreateBody(body({ kind: 'wizard' })))).toContain('kind');
    expect(fieldsOf(() => validateCreateBody(body({ kind: null })))).toContain('kind');
    expect(CASE_KINDS).toEqual(['developer', 'reviewer', 'tester']);
    expect(CASE_STATES).toEqual(['draft', 'ready', 'retired']);
  });

  it('checks project and repository names', () => {
    expect(fieldsOf(() => validateCreateBody(body({ project: '' })))).toContain('project');
    expect(fieldsOf(() => validateCreateBody(body({ repository: 'a/b' })))).toContain('repository');
    expect(fieldsOf(() => validateCreateBody(body({ repository: '' })))).toContain('repository');
  });

  it('checks the source commit shape', () => {
    for (const sourceCommit of ['z'.repeat(40), COMMIT_A.slice(0, 39), `${COMMIT_A}1`, null]) {
      expect(fieldsOf(() => validateCreateBody(body({ sourceCommit })))).toContain('sourceCommit');
    }
  });

  it('accepts every seed and solution shape', () => {
    expect(validateCreateBody(body({ seed: { from: COMMIT_A, to: COMMIT_B } })).seed).toEqual({ from: COMMIT_A, to: COMMIT_B });
    expect(validateCreateBody(body({ seed: { patch: 'diff --git a/f b/f' } })).seed).toEqual({ patch: 'diff --git a/f b/f' });
    expect(validateCreateBody(body({ solution: null })).solution).toBeNull();
  });

  it('refuses a seed with a bad commit or a bad patch', () => {
    expect(fieldsOf(() => validateCreateBody(body({ seed: { from: 'nope', to: COMMIT_B } })))).toContain('seed');
    expect(fieldsOf(() => validateCreateBody(body({ seed: { patch: '' } })))).toContain('seed');
    expect(fieldsOf(() => validateCreateBody(body({ seed: { patch: 'x'.repeat(4 * 1024 * 1024 + 1) } })))).toContain('seed');
    expect(fieldsOf(() => validateCreateBody(body({ seed: {} })))).toContain('seed');
    expect(fieldsOf(() => validateCreateBody(body({ seedCommitted: 'yes' })))).toContain('seedCommitted');
    expect(fieldsOf(() => validateCreateBody(body({ solution: { from: COMMIT_A } })))).toContain('solution');
  });

  it('checks hidden commit and paths', () => {
    expect(fieldsOf(() => validateCreateBody(body({ hidden: { commit: 'nope', paths: [] } })))).toContain('hidden');
    const tooMany = Array.from({ length: 201 }, (_, index) => `f${index}.txt`);
    expect(fieldsOf(() => validateCreateBody(body({ hidden: { commit: COMMIT_B, paths: tooMany } })))).toContain('hidden');
    expect(fieldsOf(() => validateCreateBody(body({ hidden: { commit: COMMIT_B, paths: ['/abs/path'] } })))).toContain('hidden');
    expect(fieldsOf(() => validateCreateBody(body({ hidden: { commit: COMMIT_B, paths: ['../escape'] } })))).toContain('hidden');
  });

  it('checks the prompt, readOnly, progressFile and setup', () => {
    expect(fieldsOf(() => validateCreateBody(body({ prompt: '' })))).toContain('prompt');
    expect(fieldsOf(() => validateCreateBody(body({ prompt: 'x'.repeat(20001) })))).toContain('prompt');
    expect(fieldsOf(() => validateCreateBody(body({ readOnly: 1 })))).toContain('readOnly');
    expect(fieldsOf(() => validateCreateBody(body({ progressFile: '/abs.md' })))).toContain('progressFile');
    expect(validateCreateBody(body({ progressFile: null })).progressFile).toBeNull();
    expect(fieldsOf(() => validateCreateBody(body({ setup: 'yes' })))).toContain('setup');
  });

  it('checks notes count, names and size', () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ name: `0${index}.md`, content: 'x' }));
    expect(fieldsOf(() => validateCreateBody(body({ notes: many })))).toContain('notes');
    expect(fieldsOf(() => validateCreateBody(body({ notes: [{ name: 'a/b.md', content: 'x' }] })))).toContain('notes[0].name');
    expect(fieldsOf(() => validateCreateBody(body({ notes: [{ name: 'n.md', content: 'x'.repeat(256 * 1024 + 1) }] })))).toContain('notes[0].content');
    expect(fieldsOf(() => validateCreateBody(body({ notes: [{ name: 'n.md' }] })))).toContain('notes[0].content');
  });

  it('checks every check field at its boundary', () => {
    expect(fieldsOf(() => validateCreateBody(body({ checks: [] })))).toContain('checks');
    const many = Array.from({ length: 41 }, (_, index) => check({ id: `c-${index}` }));
    expect(fieldsOf(() => validateCreateBody(body({ checks: many })))).toContain('checks');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ id: 'bad id!' })] })))).toContain('checks[0].id');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ id: 'x'.repeat(41) })] })))).toContain('checks[0].id');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ label: '' })] })))).toContain('checks[0].label');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ label: 'x'.repeat(121) })] })))).toContain('checks[0].label');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ command: '' })] })))).toContain('checks[0].command');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ command: 'x'.repeat(2001) })] })))).toContain('checks[0].command');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ expect: 'maybe' })] })))).toContain('checks[0].expect');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ before: 'maybe' })] })))).toContain('checks[0].before');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ timeoutSec: 4 })] })))).toContain('checks[0].timeoutSec');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ timeoutSec: 3601 })] })))).toContain('checks[0].timeoutSec');
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check({ required: 1 })] })))).toContain('checks[0].required');
  });

  it('refuses duplicate check ids', () => {
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check(), check()] })))).toContain('checks[1].id');
  });

  it('requires a patch exactly for checks with patch true', () => {
    const patched = check({ id: 'p1', patch: true });
    expect(fieldsOf(() => validateCreateBody(body({ checks: [patched], checkPatches: {} })))).toContain('checkPatches');
    expect(() => validateCreateBody(body({ checks: [patched], checkPatches: { p1: 'diff text' } }))).not.toThrow();
    expect(fieldsOf(() => validateCreateBody(body({ checks: [check()], checkPatches: { nope: 'diff' } })))).toContain('checkPatches');
  });

  it('checks ticks and the signal', () => {
    const many = Array.from({ length: 41 }, (_, index) => ({ task: `task ${index}`, expect: 'ticked' }));
    expect(fieldsOf(() => validateCreateBody(body({ ticks: many })))).toContain('ticks');
    expect(fieldsOf(() => validateCreateBody(body({ ticks: [{ task: '', expect: 'ticked' }] })))).toContain('ticks[0].task');
    expect(fieldsOf(() => validateCreateBody(body({ ticks: [{ task: 'do it', expect: 'sideways' }] })))).toContain('ticks[0].expect');
    expect(fieldsOf(() => validateCreateBody(body({ signal: 'DONE' })))).toContain('signal');
    expect(validateCreateBody(body({ signal: 'COMPLETE' })).signal).toBe('COMPLETE');
  });

  it('checks the time limits at their boundaries', () => {
    expect(fieldsOf(() => validateCreateBody(body({ referenceSec: 0 })))).toContain('referenceSec');
    expect(fieldsOf(() => validateCreateBody(body({ referenceSec: 86401 })))).toContain('referenceSec');
    expect(fieldsOf(() => validateCreateBody(body({ referenceSec: 1.5 })))).toContain('referenceSec');
    expect(fieldsOf(() => validateCreateBody(body({ timeLimitSec: 59 })))).toContain('timeLimitSec');
    expect(fieldsOf(() => validateCreateBody(body({ timeLimitSec: 86401 })))).toContain('timeLimitSec');
  });
});

describe('validateCheck', () => {
  it('accepts a sound check', () => {
    expect(validateCheck(check(), 0)).toEqual(check());
  });

  it('names the check index in every error', () => {
    const errors = errorsFor(() => validateCheck(check({ command: '' }), 3));
    expect(errors[0].field).toBe('checks[3].command');
  });
});

describe('validateManifest and normalizeManifest', () => {
  it('normalizes a create body into the stored manifest', () => {
    const manifest = normalizeManifest(validateCreateBody(body()));
    expect(manifest.seed).toBeNull();
    expect(manifest.solution).toEqual({ from: COMMIT_A, to: COMMIT_B });
    expect(manifest.hiddenPaths).toEqual(['frontend/tests/accounts-page.spec.ts']);
    expect(manifest.hiddenCommit).toBe(COMMIT_B);
    expect(manifest.notes).toEqual([]);
  });

  it('marks patch seeds and solutions as present without their text', () => {
    const manifest = normalizeManifest(validateCreateBody(body({
      seed: { patch: 'seed diff' },
      solution: { patch: 'solution diff' },
      notes: [{ name: '01-develop.md', content: 'notes' }],
    })));
    expect(manifest.seed).toEqual({ patch: true });
    expect(manifest.solution).toEqual({ patch: true });
    expect(manifest.notes).toEqual([{ name: '01-develop.md', bytes: 5 }]);
  });

  it('accepts a stored manifest back', () => {
    const manifest = normalizeManifest(validateCreateBody(body()));
    expect(validateManifest(manifest)).toEqual(manifest);
  });

  it('refuses a manifest with no checks or a bad solution marker', () => {
    const manifest = normalizeManifest(validateCreateBody(body()));
    expect(fieldsOf(() => validateManifest({ ...manifest, checks: [] }))).toContain('checks');
    expect(fieldsOf(() => validateManifest({ ...manifest, solution: { patch: 'text' } }))).toContain('solution');
  });
});

describe('validateValidationRecord', () => {
  const record = (overrides = {}) => ({
    revision: 1,
    at: '2026-11-28T10:20:40.000Z',
    passed: true,
    before: [{ checkId: 'c1', expected: 'fail', observed: 'fail', exitCode: 1, ms: 10, timedOut: false }],
    after: null,
    problems: [],
    ...overrides,
  });

  it('accepts a sound record and keeps after null when there is no solution', () => {
    expect(validateValidationRecord(record())).toEqual(record());
  });

  it('refuses an outcome without its timed-out record', () => {
    const bad = record({ before: [{ checkId: 'c1', expected: 'fail', observed: 'fail', exitCode: 1, ms: 10 }] });
    expect(fieldsOf(() => validateValidationRecord(bad))).toContain('validation.before[0].timedOut');
  });

  it('refuses a null before list', () => {
    expect(fieldsOf(() => validateValidationRecord(record({ before: null })))).toContain('validation.before');
  });

  it('refuses an outcome whose expected or observed is not pass or fail', () => {
    const bad = record({ before: [{ checkId: 'c1', expected: 'maybe', observed: 'fail', exitCode: 1, ms: 10, timedOut: false }] });
    expect(fieldsOf(() => validateValidationRecord(bad))).toContain('validation.before[0]');
  });
});
