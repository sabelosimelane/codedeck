import { describe, expect, it } from 'vitest';
import { failingTests } from '../src/failures.js';

describe('the failing tests in the output of a check', () => {
  it('are found in TAP, with where they are and what went wrong', () => {
    expect(failingTests([
      'TAP version 13', '# Subtest: adds a name', 'not ok 1 - adds a name', '  ---', '  duration_ms: 0.5',
      "  location: '/srv/app/test/form.test.js:2:1'", "  failureType: 'testCodeFailure'", "  error: '1 == 2'", '  stack: |-', '    error: inside the stack', '  ...',
      '# Subtest: clears', 'ok 2 - clears', '  ---', "  location: '/srv/app/test/form.test.js:9:1'", '  ...',
      '    not ok 1 - nested', '      ---', '      error: |-', '        two lines', '      ...',
      'not ok 4 - later # TODO not built', 'not ok 5 - elsewhere # SKIP no network', '# fail 2', '',
    ].join('\n'))).toEqual([
      'not ok 1 - adds a name', "  location: '/srv/app/test/form.test.js:2:1'", "  error: '1 == 2'",
      'not ok 1 - nested',
    ]);
  });

  it('are found in the output of Vitest and of the spec reporter, colours and repeats left out', () => {
    expect(failingTests([
      ' \u001b[31m❯\u001b[39m form.test.js (2 tests | 1 failed) 3ms', '     \u001b[31m×\u001b[39m shows a name 3ms', '     ✓ clears 1ms', '',
      ' FAIL  form.test.js > form > shows a name', 'AssertionError: expected 1 to be 2', ' FAIL  form.test.js > form > shows a name',
      '✖ adds a name (2.4ms)', '✔ fine (0.1ms)', '',
    ].join('\r\n'))).toEqual(['× shows a name 3ms', 'FAIL  form.test.js > form > shows a name', '✖ adds a name (2.4ms)']);
  });

  it('are found in the output of pytest, Go and Gradle', () => {
    expect(failingTests('FAILED tests/test_form.py::test_name - assert 1 == 2\n--- FAIL: TestName (0.00s)\nFormTest > name() FAILED\n1 failed, 3 passed\n'))
      .toEqual(['FAILED tests/test_form.py::test_name - assert 1 == 2', '--- FAIL: TestName (0.00s)', 'FormTest > name() FAILED']);
  });

  it('are none in output that names no test', () => {
    expect(failingTests('')).toEqual([]);
    expect(failingTests('error TS2304: Cannot find name\nit did not work, FAIL or not\n')).toEqual([]);
  });

  it('are at most 40 lines of at most 300 characters, and the rest is counted', () => {
    const found = failingTests(Array.from({ length: 50 }, (_, index) => `not ok ${index + 1} - ${'x'.repeat(400)}`).join('\n'));
    expect(found).toHaveLength(41);
    expect(found[0]).toHaveLength(300);
    expect(found.at(-1)).toBe('and 10 more lines');
  });

  it('are asked for with text', () => {
    expect(() => failingTests(undefined)).toThrow(/failingTests: output/);
  });
});
