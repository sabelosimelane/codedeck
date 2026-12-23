import { describe, expect, it } from 'vitest';
import { MAX_REPAIR_CASES, repairCases, repairCasesDispatch, repairCasesInstruction } from '../pipelines/repair-cases.js';

const repair = 'REPAIR 2 export.retry | src/export.js | A retried export is sent twice\n';
const product = repair + 'IMPACT 2 export.retry product\n';
const cases = 'CASES 2 export.retry | An export is sent once per request | retry after timeout=fail; retry after refusal=fail; first send=pass';

describe('the cases of a repair', () => {
  it('asks Verify for the rule and the other inputs that reach it, within a limit', () => {
    const text = repairCasesInstruction(2);
    expect(text).toContain('CASES 2 <check-id> | <the rule> | <reported case>=fail; <other case>=<pass|fail>');
    expect(text).toContain('CASES 2 <check-id> | <the rule> | none: <why>');
    expect(text).toMatch(/other values of the field that decides it.*other callers of the same function/);
    expect(text).toContain(`at most ${MAX_REPAIR_CASES} cases`);
    // The whole change is reviewed once; this must not bring that review back every round.
    expect(text).toContain('this is not a wider review');
    expect(text).toMatch(/one check ID: its REPAIR line, its patch and the tests it names must cover them all/);
    // Two findings of one defect each have a REPAIR line: the second must not be sent back for want of cases.
    expect(text).toContain('A REPAIR for the same defect as another writes none: same rule as <that check-id>');
    expect(() => repairCasesInstruction(0)).toThrow(/positive attempt/);
  });

  it('reads the rule and each probed case of a product repair', () => {
    expect(repairCases(product + cases, 2)).toEqual([{
      id: 'export.retry', rule: 'An export is sent once per request', none: null,
      cases: [{ name: 'retry after timeout', outcome: 'fail' }, { name: 'retry after refusal', outcome: 'fail' }, { name: 'first send', outcome: 'pass' }],
    }]);
  });

  it('accepts a repair that no other input reaches, with the reason', () => {
    expect(repairCases(product + 'CASES 2 export.retry | An export is sent once per request | none: only the scheduler sends exports', 2))
      .toEqual([{ id: 'export.retry', rule: 'An export is sent once per request', none: 'only the scheduler sends exports', cases: [] }]);
  });

  it('requires a line for every repair that is not test or evidence maintenance', () => {
    for (const note of [repair, product])
      expect(() => repairCases(note, 2)).toThrow('Add a CASES line for each product REPAIR: export.retry');
    for (const impact of ['test', 'evidence'])
      expect(repairCases(repair + `IMPACT 2 export.retry ${impact}`, 2)).toEqual([]);
    expect(repairCases('# nothing to repair', 2)).toEqual([]);
  });

  it('reads what is there without asking for the rest when the note was written before this was asked', () => {
    expect(repairCases(product, 2, { complete: false })).toEqual([]);
    expect(repairCases(product + cases, 2, { complete: false })).toHaveLength(1);
  });

  it.each([
    ['one case only', 'An export is sent once | retry after timeout=fail', /give 2 to 6 cases/],
    ['more cases than the limit', 'An export is sent once | ' + Array.from({ length: 7 }, (_, i) => `case ${i}=fail`).join('; '), /give 2 to 6 cases/],
    ['no failing case', 'An export is sent once | retry=pass; first send=pass', /needs the reported case as fail/],
    ['an outcome other than pass or fail', 'An export is sent once | retry=fail; first send=skipped', /<case>=<pass\|fail>/],
    ['a case named twice', 'An export is sent once | retry=fail; retry=pass', /names a case twice/],
    ['no rule', ' | retry=fail; first send=pass', /requires the rule/],
    ['none without a reason', 'An export is sent once | none:', /requires a reason/],
    ['a rule longer than the limit', 'x'.repeat(301) + ' | retry=fail; first send=pass', /rule is 301 characters; the limit is 300/],
    ['a case longer than the limit', 'An export is sent once | ' + 'y'.repeat(121) + '=fail; first send=pass', /case is 121 characters; the limit is 120/],
    ['a control character', 'An export is sent once | retry\u0007=fail; first send=pass', /control character/],
  ])('refuses %s', (_case, rest, pattern) => {
    expect(() => repairCases(product + 'CASES 2 export.retry | ' + rest, 2)).toThrow(pattern);
  });

  it.each([
    ['a repair that is not in this note', 'CASES 2 export.other | A rule | a=fail; b=pass', /unique current REPAIR ID/],
    ['a second line for one repair', cases + '\n' + cases, /unique current REPAIR ID/],
    ['a later attempt', cases.replace('CASES 2', 'CASES 3'), /CASES requires the current attempt/],
    ['a line without its fields', 'CASES export.retry', /CASES requires the current attempt, a repair ID, the rule and its cases/],
  ])('refuses %s', (_case, lines, pattern) => {
    expect(() => repairCases(product + lines, 2)).toThrow(pattern);
  });

  it('accepts a second repair of the same defect that points to the first', () => {
    const second = 'REPAIR 2 review-1-2-1 | src/export.js | Same defect as export.retry\n';
    expect(repairCases(product + second + cases + '\nCASES 2 review-1-2-1 | An export is sent once per request | none: same rule as export.retry', 2)
      .map(item => item.none)).toEqual([null, 'same rule as export.retry']);
    expect(() => repairCases(product + second + cases, 2)).toThrow('Add a CASES line for each product REPAIR: review-1-2-1');
  });

  it('ignores the lines of earlier attempts', () => {
    const earlier = 'CASES 1 export.old | A rule of the last round | a=fail; b=pass\n';
    expect(repairCases(earlier + product + cases, 2)).toHaveLength(1);
  });

  it('refuses a note or an attempt it cannot read', () => {
    expect(() => repairCases(null, 2)).toThrow(/Test note/);
    expect(() => repairCases(product, 0)).toThrow(/positive attempt/);
  });

  it('tells Develop to fix the rule and to test every case, without copying the lines into its prompt', () => {
    const note = '.codedeck/runs/abcdef12/01-verify.md';
    const text = repairCasesDispatch(repairCases(product + cases, 2), note);
    expect(text).toContain('\n1 of these repairs has a CASES line in ' + note + ': the rule that broke and the cases of it that Verify probed.');
    // A round with many repairs must not outgrow the prompt limit: the size does not depend on the lines.
    expect(text).not.toContain('retry after timeout');
    expect(repairCasesDispatch(Array(16).fill(repairCases(product + cases, 2)[0]), note)).toHaveLength(text.length + '16'.length - '1'.length + 'have'.length - 'has'.length);
    expect(text).toMatch(/Fix the rule where it is decided, not only the reported case/);
    expect(text).toMatch(/regression test for every listed case, passing ones included/);
    expect(text).toMatch(/takes precedence over applying a patch as written/);
    expect(text).toContain('do not widen beyond the rule');
    expect(repairCasesDispatch([], note)).toBe('');
    expect(() => repairCasesDispatch(null, note)).toThrow(/list of cases/);
    for (const path of [undefined, '', 'notes\n01-verify.md'])
      expect(() => repairCasesDispatch(repairCases(product + cases, 2), path)).toThrow(/note path/);
  });
});
