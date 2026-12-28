import { describe, expect, it } from 'vitest';
import {
  checkVerifierEligibility,
  classifyVerificationFailure,
  evaluateAdaptiveAcceptance,
  validateTestOnlyPatch,
} from '../pipelines/adaptive-verification.js';

// The rules on their own. That the engine applies them, and the first judgement, the retention of risks and
// the refusal of product edits, which older guards decide, is in adaptive-verification-engine.test.js.
describe('verifier eligibility (§8.1)', () => {
  const base = {
    verifierAgentId: 'verifier-1',
    verifierSessionId: 'sess-verify-1',
    authors: ['dev-1'],
    reporterAgentIds: ['reporter-1'],
    specialistAgentIds: ['spec-1'],
    developerSessionIds: ['sess-dev-1'],
  };

  it('allows a fresh independent verifier outside the implementation chain', () => {
    expect(checkVerifierEligibility(base)).toEqual({
      eligible: true,
      deniedRole: null,
      reason: null,
    });
  });

  it('denies an author of the candidate', () => {
    expect(checkVerifierEligibility({ ...base, verifierAgentId: 'dev-1' })).toMatchObject({
      eligible: false,
      deniedRole: 'author',
    });
  });

  it('denies the reporter of the issue', () => {
    expect(checkVerifierEligibility({ ...base, verifierAgentId: 'reporter-1' })).toMatchObject({
      eligible: false,
      deniedRole: 'reporter',
    });
  });

  it('denies the specialist who attempted a repair', () => {
    expect(checkVerifierEligibility({ ...base, verifierAgentId: 'spec-1' })).toMatchObject({
      eligible: false,
      deniedRole: 'specialist',
    });
  });

  it('denies a reused session from development even with a different agent ID', () => {
    expect(checkVerifierEligibility({ ...base, verifierSessionId: 'sess-dev-1' })).toMatchObject({
      eligible: false,
      deniedRole: 'session',
    });
  });

  it('rejects missing verifierAgentId', () => {
    expect(() => checkVerifierEligibility({ ...base, verifierAgentId: '' })).toThrow(TypeError);
  });
});

describe('the content of a test-only patch (§8.2)', () => {
  const path = 'server/__tests__/a.test.js';
  const works = "it('works', () => { expect(x).toBe(1); });";

  it('accepts a correction and a new test', () => {
    expect(validateTestOnlyPatch({ uncompared: [], changes: [
      { path, before: works, after: works.replace('1', '2') },
      { path: 'server/__tests__/gap.test.js', before: null, after: works },
    ] })).toEqual({ ok: true, violations: [] });
  });

  it.each([
    ["it.skip('works', () => {});"], ["it.only('works', () => {});"], ["test.todo('works');"], ["xit('works', () => {});"],
    ["describe.skipIf(true)('works', () => {});"], ["it.concurrent.skip('works', () => {});"], ['@Disabled\nvoid works() {}'],
    ['@pytest.mark.skip\ndef test_works(): pass'], ['func TestWorks(t *testing.T) { t.Skip("later") }'],
    ['@unittest.skipUnless(False, "later")\ndef test_works(self): pass'], ['def test_works(self): self.skipTest("later")'],
    ["it['skip']('works', () => {});"], ["it('works', context => { context.skip(); });"],
  ])('refuses to switch a check off with %s', after => {
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: works, after }] }).violations)
      .toEqual([expect.objectContaining({ path, code: 'test_weakened' })]);
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: null, after }] }).ok).toBe(false);
  });

  it('refuses one more switched-off check beside an old one, and leaves the old one', () => {
    const old = "it.skip('old', () => {});\n";
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: old + works, after: old + works.replace('1', '2') }] }).ok).toBe(true);
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: old + works, after: old + works.replace('it(', 'it.skip(') }] }).ok).toBe(false);
  });

  it('refuses to exchange one switched-off check for another', () => {
    const [skipped, runs] = ["it.skip('old', () => {});", "it('works', () => {});"];
    const swapped = "it('old', () => {});\nit.skip('works', () => {});";
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: `${skipped}\n${runs}`, after: swapped }] }).ok).toBe(false);
    const java = (first, second) => `${first}@Test void one() {}\n${second}@Test void two() {}\n`;
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: java('@Disabled\n', ''), after: java('', '@Disabled\n') }] }).ok).toBe(false);
  });

  it('refuses to bring a commented-out skip into use', () => {
    const line = "it.skip('works', () => {});";
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: `// ${line}`, after: line }] }).ok).toBe(false);
  });

  it('refuses a skipped call with a comment between its receiver and method', () => {
    const after = "it /* reason */ .skip('works', () => {});";
    expect(validateTestOnlyPatch({uncompared:[],changes:[{path,before:works,after}]}).ok).toBe(false);
  });

  it('does not take ordinary words for a switched-off check', () => {
    const after = "it('may skip', () => { profit(1); list.skip(2); expect(only).toBe(1); });";
    expect(validateTestOnlyPatch({ uncompared: [], changes: [{ path, before: works, after: `${works}\n${after}` }] }).ok).toBe(true);
  });

  it('refuses the whole patch for one path that cannot be compared', () => {
    expect(validateTestOnlyPatch({ uncompared: ['src/link.js'], changes: [{ path, before: works, after: works.replace('1', '2') }] }))
      .toEqual({ ok: false, violations: [expect.objectContaining({ path: 'src/link.js', code: 'uncompared_path' })] });
  });

  it.each([
    ['uncompared', { uncompared: [''], changes: [] }],
    ['changes', { uncompared: [], changes: null }],
    ['path', { uncompared: [], changes: [{ path: '', before: null, after: '' }] }],
    ['before', { uncompared: [], changes: [{ path, before: undefined, after: '' }] }],
    ['after', { uncompared: [], changes: [{ path, before: null, after: null }] }],
  ])('refuses input without a valid %s', (field, input) => {
    expect(() => validateTestOnlyPatch(input)).toThrow(field);
  });
});

describe('every active check stays in a correction (§8.2)', () => {
  const file = 'src/total.test.js';
  const body = 'expect(total([1, 2])).toBe(3);';
  const adds = `it('adds', () => { ${body} });`;
  const judge = (before, after, path = file) => validateTestOnlyPatch({ uncompared: [], changes: [{ path, before, after }] });
  const refused = (before, after, path = file) => expect(judge(before, after, path).violations)
    .toEqual([expect.objectContaining({ path, code: 'test_weakened' })]);
  const accepted = (before, after, path = file) => expect(judge(before, after, path)).toEqual({ ok: true, violations: [] });

  it.each([
    ['the option skip', `it('adds', { skip: true }, () => { ${body} });`],
    ['a reason as the option skip', `it('adds', { skip: 'later' }, () => { ${body} });`],
    ['the quoted option skip', `it('adds', { 'skip': true }, () => { ${body} });`],
    ['the option skip after the callback', `it('adds', () => { ${body} }, { skip: true });`],
    ['the option todo', `it('adds', { todo: true }, () => { ${body} });`],
    ['the option only', `it('adds', { only: true }, () => { ${body} });`],
    ['the option fails', `it('adds', { fails: true }, () => { ${body} });`],
    ['a condition as the option skip', `it('adds', { skip: !process.env.CI }, () => { ${body} });`],
    ['spread options', `const off = { skip: true };\nit('adds', { ...off }, () => { ${body} });`],
    ['options in a variable', `const off = { skip: true };\nit('adds', off, () => { ${body} });`],
    ['options of a call', `it('adds', options(), () => { ${body} });`],
    ['a computed option', `it('adds', { [key]: true }, () => { ${body} });`],
    ['options of its suite', `describe('adds', { skip: true }, () => { ${adds} });`],
    ['it.skip', `it.skip('adds', () => { ${body} });`],
    ['it.skipIf', `it.skipIf(process.env.CI)('adds', () => { ${body} });`],
    ['it.runIf', `it.runIf(process.env.CI)('adds', () => { ${body} });`],
    ['it.fails', `it.fails('adds', () => { ${body} });`],
    ['a computed member', `it[mode]('adds', () => { ${body} });`],
    ['an alias of it.skip', `const check = it.skip;\ncheck('adds', () => { ${body} });`],
    ['a choice between it and it.skip', `const check = process.env.CI ? it : it.skip;\ncheck('adds', () => { ${body} });`],
    ['its own it', `const it = () => {};\n${adds}`],
    ['another only', `${adds}\nit.only('other', () => { ${body} });`],
    ['an imported it of unknown origin', `import { it } from './quiet.js';\n${adds}`],
    ['no callback', "it('adds');"],
    ['no assertion', "it('adds', () => {});"],
    ['a condition around it', `if (process.env.CI) { ${adds} }`],
    ['a short circuit around it', `process.env.CI && ${adds}`],
    ['a loop over nothing', `for (const one of []) { ${adds} }`],
    ['a function nobody calls', `function later() { ${adds} }`],
    ['a comment', `// ${adds}\nit('other', () => { ${body} });`],
    ['a text that does not parse', `it('adds', () => { ${body} );`],
    ['a skip in beforeEach', `beforeEach(ctx => ctx.skip());\n${adds}`],
  ])('refuses %s', (_name, after) => refused(adds, after));

  it.each([
    ['t', 't => { t.skip();'], ['any parameter name', 'banana => { banana.skip();'], ['a condition', 't => { t.skip(process.env.CI);'],
    ['a destructured skip', '({ skip }) => { skip();'], ['a renamed skip', '({ skip: later }) => { later();'],
    ['an alias of the context', 't => { const c = t; c.skip();'], ['a skip taken from the context', 't => { const { skip } = t; skip();'],
    ['a stored skip', 't => { const later = t.skip; later();'], ['a computed skip', "t => { t['skip']();"],
    ['a dynamic member', 't => { t[mode]();'], ['todo', 't => { t.todo();'], ['skipIf', 'async t => { t.skipIf(true)();'],
    ['this', 'function () { this.skip();'], ['a helper that is given the context', 't => { bail(t);'],
    ['a helper that is given it in an object', 't => { bail({ t });'], ['all arguments', '(...all) => { all[0].skip();'],
    ['the arguments object', 'function () { arguments[0].skip();'], ['a function of its own', 't => { const stop = () => t.skip(); stop();'],
    ['a plain function', 'function (t) { t.skip();'], ['an early return', '() => { return;'],
    ['a conditional return', '() => { if (process.env.CI) return;'],
  ])('refuses a skip in the body through %s', (_name, head) => refused(adds, `it('adds', ${head} ${body} });`));

  it.each([
    ['a condition', `if (process.env.CI) { ${body} }`], ['a condition that never holds', `if (false) { ${body} }`],
    ['a catch that hides the failure', `try { ${body} } catch { /* fine */ }`],
  ])('refuses assertions put under %s', (_name, inner) => refused(adds, `it('adds', () => { ${inner} });`));

  it.each([
    ['removed', `${adds}\nit('other', () => { ${body} });`, `it('other', () => { ${body} });`],
    ['replaced', adds, "it('unrelated', () => { expect(true).toBe(true); });"],
    ['renamed', adds, adds.replace('adds', 'adds two')],
    ['moved to another suite', `describe('a', () => { ${adds} });`, `describe('b', () => { ${adds} });`],
    ['removed from one of two suites', `describe('a', () => { ${adds} });\ndescribe('b', () => { ${adds} });`, `describe('a', () => { ${adds} });\ndescribe('b', () => {});`],
    ['doubled', adds, `${adds}\n${adds.replace('3', '4')}`],
    ['one of a changed double', `${adds}\n${adds}`, `${adds}\n${adds.replace('3', '4')}`],
    ['a changed dynamic title', "it(`adds ${name}`, () => { expect(x).toBe(1); });", "it(`adds ${other}`, () => { expect(x).toBe(1); });"],
    ['a table without a row', "it.each([[1, 2], [2, 3]])('adds %i', (a, b) => { expect(a + 1).toBe(b); });", "it.each([[1, 2]])('adds %i', (a, b) => { expect(a + 1).toBe(b); });"],
    ['a table with another named row', "it.each([['one', 1]])('adds %s', (_n, a) => { expect(a).toBe(1); });", "it.each([['two', 1]])('adds %s', (_n, a) => { expect(a).toBe(1); });"],
    ['a stored table without a row', "const rows = [1, 2];\nit.each(rows)('adds %i', a => { expect(a).toBe(a); });", "const rows = [1];\nit.each(rows)('adds %i', a => { expect(a).toBe(a); });"],
    ['a filtered table', "const rows = [1, 2];\nit.each(rows)('adds %i', a => { expect(a).toBe(a); });", "const rows = [1, 2];\nit.each(rows.filter(a => a > 1))('adds %i', a => { expect(a).toBe(a); });"],
    ['a list that is filled with less', "const rows = [];\nfor (const n of [1, 2]) rows.push(n);\nit.each(rows)('adds %i', n => { expect(n).toBe(n); });", "const rows = [];\nfor (const n of [1]) rows.push(n);\nit.each(rows)('adds %i', n => { expect(n).toBe(n); });"],
    ['a tagged table without a row', "it.each`a | b\n${1} | ${2}\n${2} | ${3}`('adds $a', ({ a, b }) => { expect(a + 1).toBe(b); });", "it.each`a | b\n${1} | ${2}`('adds $a', ({ a, b }) => { expect(a + 1).toBe(b); });"],
    ['a loop with fewer turns', `for (const n of [1, 2]) { it(\`adds \${n}\`, () => { ${body} }); }`, `for (const n of [1]) { it(\`adds \${n}\`, () => { ${body} }); }`],
    ['a forEach with fewer turns', `[1, 2].forEach(n => { it(\`adds \${n}\`, () => { ${body} }); });`, `[1].forEach(n => { it(\`adds \${n}\`, () => { ${body} }); });`],
    ['a dropped call of a function that declares tests', `const both = name => it(name, () => { ${body} });\nboth('a'); both('b');`, `const both = name => it(name, () => { ${body} });\nboth('a');`],
    ['a node subtest', `test('sum', async t => { await t.test('adds', () => { ${body} }); expect(1).toBe(1); });`, "test('sum', async t => { expect(1).toBe(1); });"],
    ['a file that did not parse before', 'it(', adds],
  ])('refuses a test that is %s', (_name, before, after) => refused(before, after));

  it.each([
    ['an expectation and inputs', adds, "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });"],
    ['a body with more statements', adds, `it('adds', async () => { const list = await load(); if (!list) throw new Error('none'); ${body} });`],
    ['a new test beside it', adds, `${adds}\nit('adds none', () => { expect(total([])).toBe(0); });`],
    ['the order of tests', `${adds}\nit('b', () => { ${body} });`, `it('b', () => { ${body} });\n${adds}`],
    ['a time limit', adds, `it('adds', () => { ${body} }, 20_000);`],
    ['harmless options', adds, `it('adds', { timeout: 500, skip: false }, () => { ${body} });`],
    ['test for it', adds, adds.replace('it(', 'test(')],
    ['a table row', "it.each([['one', 1, 2]])('adds %s', (_n, a, b) => { expect(a + 1).toBe(b); });", "it.each([['one', 2, 3], ['two', 3, 4]])('adds %s', (_n, a, b) => { expect(a + 1).toBe(b); });"],
    ['a test beside an unchanged skip', `it('old', { skip: true }, () => {});\nit('older', t => { t.skip(); });\n${adds}`, `it('old', { skip: true }, () => {});\nit('older', t => { t.skip(); });\n${adds.replace('3', '4')}`],
    ['a test beside an unchanged double', `it('same', () => {});\nit('same', () => {});\n${adds}`, `it('same', () => {});\nit('same', () => {});\n${adds.replace('3', '4')}`],
    ['a test that is switched on again', `it.skip('adds', () => { ${body} });`, adds],
    ['a hook', `beforeEach(() => { reset(); });\n${adds}`, `beforeEach(async () => { await reset(); });\n${adds}`],
    ['a test under an unchanged condition', `describe.skipIf(!tool)('live', () => { ${adds} });`, `describe.skipIf(!tool)('live', () => { ${adds.replace('3', '4')} });`],
    ['a return inside a helper of the test', adds, `it('adds', () => { const pick = one => { return one; }; expect(total([pick(1), 2])).toBe(3); });`],
    ['a return inside a method of the test', adds, `it('adds', () => { const pick = { one() { return 1; } }; expect(total([pick.one(), 2])).toBe(3); });`],
    ['a test beside a hook that returns early', `afterEach(() => { if (!open) return; close(); });\n${adds}`, `afterEach(() => { if (!open) return; close(open); });\n${adds}`],
    ['a test over a list that is filled first', `const rows = [];\nfor (const n of [1, 2]) rows.push(n);\nit.each(rows)('adds %i', n => { expect(n).toBe(1); });`, `const rows = [];\nfor (const n of [1, 2]) rows.push(n);\nit.each(rows)('adds %i', n => { expect(n).toBe(n); });`],
    ['a test with a helper called test', adds, `it('adds', () => { const test = one => total(one); expect(test([1, 2])).toBe(3); });`],
    ['a new suite whose rows are mapped', adds, `${adds}\ndescribe('more', () => { const rows = [1, 2].map(n => { return n + 1; }); it.each(rows)('adds %i', n => { expect(n).toBe(n); }); });`],
    ['another object with a skip of its own', adds, `it('adds', () => { list.skip(2); ${body} });`],
    ['typescript', adds, `it('adds', () => { const list: number[] = [1, 2]; expect(total(list as number[])).toBe(3); });`, 'src/total.test.ts'],
  ])('accepts a correction of %s', (_name, before, after, path) => accepted(before, after, path));

  const py = 'def test_adds():\n    assert total([1, 2]) == 3\n';
  const go = 'package sum\n\nfunc TestAdds(t *testing.T) {\n\tif Total(1, 2) != 3 {\n\t\tt.Fatal("sum")\n\t}\n}\n';
  const java = 'class TotalTest {\n  @Test\n  void adds() { assertEquals(3, total(1, 2)); }\n}\n';
  const kt = 'class TotalTest {\n  @Test\n  fun `adds two`() { assertEquals(3, total(1, 2)) }\n}\n';
  it.each([
    ['python', 'src/test_total.py', py, py.replace('2]) == 3', '3]) == 4')],
    ['python, a new test', 'src/test_total.py', py, `${py}\ndef test_none():\n    assert total([]) == 0\n`],
    ['python beside an unchanged skip', 'src/test_total.py', `@pytest.mark.skip\ndef test_old(): pass\n\n${py}`, `@pytest.mark.skip\ndef test_old(): pass\n\n${py.replace('== 3', '== 4')}`],
    ['python with a skip in words', 'src/test_total.py', py, py.replace('assert', '# pytest.skip("no")\n    assert')],
    ['go', 'src/total_test.go', go, go.replace('!= 3', '!= 4')],
    ['java', 'src/TotalTest.java', java, java.replace('assertEquals(3', 'assertEquals(4')],
    ['kotlin', 'src/TotalTest.kt', kt, kt.replace('assertEquals(3', 'assertEquals(4')],
  ])('accepts a correction in %s', (_name, path, before, after) => accepted(before, after, path));

  it.each([
    ['python marker', 'src/test_total.py', py, `@pytest.mark.skip\n${py}`],
    ['python module marker', 'src/test_total.py', py, `pytestmark = pytest.mark.skip\n${py}`],
    ['python skip in the body', 'src/test_total.py', py, py.replace('    assert', '    pytest.skip("later")\n    assert')],
    ['python early return', 'src/test_total.py', py, py.replace('    assert', '    return\n    assert')],
    ['python without its assertion', 'src/test_total.py', py, 'def test_adds():\n    pass\n'],
    ['python renamed', 'src/test_total.py', py, py.replace('test_adds', 'adds')],
    ['python replaced', 'src/test_total.py', py, 'def test_other():\n    assert True\n'],
    ['python shadowed', 'src/test_total.py', py, `${py}\ndef test_adds():\n    assert True\n`],
    ['python under a condition', 'src/test_total.py', py, `if False:\n    def test_adds():\n        assert total([1, 2]) == 3\n`],
    ['python table without a row', 'src/test_total.py', `@pytest.mark.parametrize("a", [1, 2])\n${py}`, `@pytest.mark.parametrize("a", [1])\n${py}`],
    ['go skip', 'src/total_test.go', go, go.replace('\tif', '\tt.Skip("later")\n\tif')],
    ['go skip through another name', 'src/total_test.go', go, go.replace('t *testing.T', 'x *testing.T').replace('\tif', '\tx.SkipNow()\n\tif').replace('t.Fatal', 'x.Fatal')],
    ['go replaced', 'src/total_test.go', go, go.replace('TestAdds', 'TestOther')],
    ['go build tag', 'src/total_test.go', go, `//go:build never\n\n${go}`],
    ['go subtest dropped', 'src/total_test.go', go.replace('\tif', '\tt.Run("small", small)\n\tif'), go],
    ['java @Disabled', 'src/TotalTest.java', java, java.replace('@Test', '@Test @Disabled')],
    ['java class @Disabled', 'src/TotalTest.java', java, `@Disabled\n${java}`],
    ['java without @Test', 'src/TotalTest.java', java, java.replace('@Test', '')],
    ['java replaced', 'src/TotalTest.java', java, java.replace('adds', 'other')],
    ['java assumption', 'src/TotalTest.java', java, java.replace('{ assert', '{ assumeTrue(false); assert')],
    ['kotlin @Ignore', 'src/TotalTest.kt', kt, kt.replace('@Test', '@Ignore @Test')],
    ['kotlin renamed', 'src/TotalTest.kt', kt, kt.replace('adds two', 'adds')],
    ['a language it cannot read', 'src/total_test.rb', "it 'adds' do\nend", "it 'other' do\nend"],
  ])('refuses %s', (_name, path, before, after) => refused(before, after, path));

  // The same skip under another condition, an exit that is not a return, and names that stop meaning the runner's.
  it.each([
    ['a conditional skip made unconditional', `it('adds', t => { if (!tool) t.skip(); ${body} });`, `it('adds', t => { t.skip(); ${body} });`],
    ['a skip with another condition', `it('adds', t => { t.skip(!tool); ${body} });`, `it('adds', t => { t.skip(true); ${body} });`],
    ['a second skip like the first', `it('adds', t => { if (a) t.skip(); ${body} });`, `it('adds', t => { if (a) t.skip(); if (b) t.skip(); ${body} });`],
    ['a destructured skip made unconditional', `it('adds', ({ skip }) => { if (!tool) skip(); ${body} });`, `it('adds', ({ skip }) => { skip(); ${body} });`],
    ['assertions in a function nobody calls', adds, `it('adds', () => { const later = () => { ${body} }; });`],
    ['assertions in a declared function nobody calls', adds, `it('adds', () => { function later() { ${body} } });`],
    ['a continue before the assertion', `it('adds', () => { for (const n of rows) { ${body} } });`, `it('adds', () => { for (const n of rows) { continue; ${body} } });`],
    ['a conditional continue before the assertion', `it('adds', () => { for (const n of rows) { ${body} } });`, `it('adds', () => { for (const n of rows) { if (n) continue; ${body} } });`],
    ['a break out of a labelled block', adds, `it('adds', () => { all: { break all; ${body} } });`],
    ['a break before a declared test', `for (const n of [1, 2]) { ${adds} }`, `for (const n of [1, 2]) { break; ${adds} }`],
    ['it assigned anew', adds, `it = () => {};\n${adds}`],
    ['a global it assigned anew', adds, `globalThis.it = () => {};\n${adds}`],
    ['it taken from a list', adds, `[it] = [() => {}];\n${adds}`],
    ['it taken from an object', adds, `({ it } = quiet);\n${adds}`],
    ['another name of it assigned anew', `import { it as check } from 'vitest';\ncheck('adds', () => { ${body} });`, `import { it as check } from 'vitest';\ncheck = () => {};\ncheck('adds', () => { ${body} });`],
    ['assertions in a function that is only named', adds, `it('adds', () => { const later = () => { ${body} }; void later; });`],
    ['a member of it assigned anew', `it.each([1])('adds %i', () => { ${body} });`, `it.each = () => () => {};\nit.each([1])('adds %i', () => { ${body} });`],
  ])('refuses %s', (_name, before, after) => refused(before, after));

  it.each([
    ['a loop that stops after its assertion', adds, `it('adds', () => { for (const n of [1, 2]) { expect(total([n])).toBe(n); if (n > 1) break; } });`],
    ['a function that the test calls', adds, `it('adds', () => { const sums = () => { ${body} }; sums(); });`],
    ['a switch with breaks', adds, `it('adds', () => { let n; switch (kind) { case 1: n = 1; break; default: n = 2; } expect(total([n])).toBe(n); });`],
    ['a test with an unchanged conditional skip', `it('adds', t => { if (!tool) t.skip(); ${body} });`, `it('adds', t => { if (!tool) t.skip(); ${body.replace('3', '4')} });`],
  ])('accepts %s', (_name, before, after) => accepted(before, after));

  it.each([
    ['python skip made unconditional', 'src/test_total.py', 'def test_adds():\n    if old:\n        pytest.skip("no")\n    assert 1 == n\n', 'def test_adds():\n    pytest.skip("no")\n    assert 1 == n\n'],
    ['go skip made unconditional', 'src/total_test.go', 'func TestA(t *testing.T) {\n\tif old {\n\t\tt.Skip("no")\n\t}\n\tt.Error(1)\n}\n', 'func TestA(t *testing.T) {\n\tt.Skip("no")\n\tt.Error(1)\n}\n'],
    ['python skip on one line with another condition', 'src/test_total.py', 'def test_adds():\n    if old: pytest.skip("no")\n    assert 1 == n\n', 'def test_adds():\n    if True: pytest.skip("no")\n    assert 1 == n\n'],
    ['python skip in the else of another condition', 'src/test_total.py', 'def test_adds():\n    if new:\n        run()\n    else:\n        pytest.skip("no")\n    assert 1 == n\n', 'def test_adds():\n    if False or 0:\n        run()\n    else:\n        pytest.skip("no")\n    assert 1 == n\n'],
    ['go skip in the else of another condition', 'src/total_test.go', 'func TestA(t *testing.T) {\n\tif fresh {\n\t\trun()\n\t} else {\n\t\tt.Skip("no")\n\t}\n\tt.Error(1)\n}\n', 'func TestA(t *testing.T) {\n\tif 1 > 2 {\n\t\trun()\n\t} else {\n\t\tt.Skip("no")\n\t}\n\tt.Error(1)\n}\n'],
    ['python assertions in a function that is only named', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    def later():\n        assert 1 == n\n    later\n'],
    ['python test replaced in a list of names', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    assert 1 == n\nother, test_adds = None, None\n'],
    ['python test replaced by a loop', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    assert 1 == n\nfor test_adds in [None]: pass\n'],
    ['python assertions in a function nobody calls', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    def later():\n        assert 1 == n\n'],
    ['python assertions over nothing', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    for n in []:\n        assert 1 == n\n'],
    ['python failures suppressed', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    with suppress(AssertionError):\n        assert 1 == n\n'],
    ['python test deleted', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    assert 1 == n\ndel test_adds\n'],
    ['python test assigned anew', 'src/test_total.py', 'def test_adds():\n    assert 1 == n\n', 'def test_adds():\n    assert 1 == n\ntest_adds = None\n'],
  ])('refuses %s', (_name, path, before, after) => refused(before, after, path));

  it('names the test it refuses', () => {
    expect(judge(adds, "it('other', () => { expect(1).toBe(1); });").violations[0].reason).toContain('adds');
  });
});

describe('whose work a reported failure is (§8.3)', () => {
  it.each([
    ['a reproduced product fault', { impact: 'product', cause: 'implementation', reproduced: true }, 'behaviour', 'develop'],
    ['a reproduced fault without a class', { impact: null, cause: null, reproduced: true }, 'behaviour', 'develop'],
    ['a product fault nobody reproduced', { impact: 'product', cause: 'implementation', reproduced: false }, 'uncertain', 'diagnose'],
    ['a fault without a class nobody reproduced', { impact: null, cause: 'unresolved', reproduced: false }, 'uncertain', 'diagnose'],
    ['a wrong test', { impact: 'test', cause: null, reproduced: true }, 'test', 'verify'],
    ['missing evidence', { impact: 'evidence', cause: null, reproduced: false }, 'evidence', 'verify'],
    ['a fault of the verification', { impact: null, cause: 'verification', reproduced: true }, 'test', 'verify'],
    ['a failure shown on the base', { impact: null, cause: 'baseline', reproduced: true }, 'baseline', 'verify'],
    ['a fault of the environment', { impact: null, cause: 'infrastructure', reproduced: false }, 'environment', 'develop'],
    ['a product fault filed under verification', { impact: 'product', cause: 'verification', reproduced: true }, 'behaviour', 'develop'],
  ])('gives %s to its owner', (_name, input, category, owner) => {
    expect(classifyVerificationFailure(input)).toEqual({ category, owner });
  });

  it.each([
    ['impact', { impact: 'other', cause: null, reproduced: true }],
    ['cause', { impact: null, cause: '', reproduced: true }],
    ['reproduced', { impact: null, cause: null, reproduced: undefined }],
  ])('refuses input without a valid %s', (field, input) => {
    expect(() => classifyVerificationFailure(input)).toThrow(field);
  });
});

describe('acceptance beyond the closing decision of every workflow (§8.4)', () => {
  const accepted = { obligationIds: ['OB-1', 'OB-2'], settledIds: ['OB-1', 'OB-2', 'EXTRA'], judgedFirst: true, verifierEligible: true, openQuestions: 0 };

  it('finds nothing when every condition holds', () => {
    expect(evaluateAdaptiveAcceptance(accepted)).toEqual([]);
  });

  it.each([
    ['an uncovered last obligation', { settledIds: ['OB-1'] }, 'test', 'OB-2'],
    ['no first judgement', { judgedFirst: false }, 'test', 'first judgement'],
    ['an open question to the owner', { openQuestions: 2 }, 'repair', '2 open'],
    ['a verifier that is not independent', { verifierEligible: false }, 'owner', 'outside Develop'],
  ])('blocks on %s', (_name, change, route, words) => {
    expect(evaluateAdaptiveAcceptance({ ...accepted, ...change })).toEqual([{ route, reason: expect.stringContaining(words) }]);
  });

  it.each([
    ['obligationIds', []], ['settledIds', null], ['judgedFirst', 1], ['verifierEligible', undefined], ['openQuestions', -1],
  ])('refuses input without a valid %s', (field, value) => {
    expect(() => evaluateAdaptiveAcceptance({ ...accepted, [field]: value })).toThrow(field);
  });
});

// Every assertion that ran stays and runs under the same conditions, not only one of them (repair of review-1-2-2).
describe('each live assertion of a test stays in a correction (§8.2)', () => {
  const file = 'src/total.test.js';
  const first = 'expect(total([1, 2])).toBe(3);';
  const second = 'expect(total([1, 2, 3])).toBe(7);';
  const two = (rest, name = 'it') => `${name}('adds', () => { ${first} ${rest} });`;
  const judge = (before, after, path = file) => validateTestOnlyPatch({ uncompared: [], changes: [{ path, before, after }] });
  const refused = (before, after, path = file) => expect(judge(before, after, path).violations)
    .toEqual([expect.objectContaining({ path, code: 'test_weakened' })]);
  const accepted = (before, after, path = file) => expect(judge(before, after, path)).toEqual({ ok: true, violations: [] });

  it.each([
    ['remove failing second expectation', two(second), two('')],
    ['guard second with if false', two(second), two(`if (false) { ${second} }`)],
    ['second in uncalled function', two(second), two(`function later() { ${second} }`)],
    ['second in uncalled arrow', two(second), two(`const later = () => { ${second} };`)],
    ['it.skip', two(second), two(second, 'it.skip')],
  ])('refuses: %s', (_name, before, after) => refused(before, after));

  it.each([
    ['correct 7 to 6 retaining both assertions', two(second), two(second.replace('7', '6'))],
  ])('accepts: %s', (_name, before, after) => accepted(before, after));

  it.each([
    ['a conditional rethrow after an assertion', `try { ${second} } catch (e) { expect(e).toBeDefined(); if (strict) throw e; }`],
    ['a named function as the subject', `const check = () => { ${second} }; expect(check).toBeDefined();`],
    ['a matcher parameter', `expect(value).toEqual(() => { ${second} });`],
    ['a nested function value', `expect({ check: () => { ${second} } }).toBeTruthy();`],
    ['a matcher that expects failure', `expect(() => { ${second} }).toThrow();`],
  ])('rejects a hidden failure through %s', (_name, replacement) => refused(two(second), two(replacement)));

  it.each([
    ['an immediate call', `(() => { ${second} })();`],
    ['an invocation inside an argument', `expect((() => { ${second} return true; })()).toBe(true);`],
    ['a handler that checks and rethrows', `try { ${second} } catch (e) { expect(e).toBeDefined(); throw e; }`],
  ])('keeps a propagating assertion through %s', (_name, replacement) => accepted(two(second), two(replacement)));

  const other = "expect(label()).toBe('Total');";
  it.each([
    ['a second assertion under a new guard', two(second), two(`if (process.env.CI) { ${second} }`)],
    ['after a new return', two(second), two(`if (quiet) return; ${second}`)],
    ['held in an object', two(second), two(`const later = { run: () => { ${second} } };`)],
    ['in an arrow handed to nothing', two(second), two(`void (() => { ${second} });`)],
    ['in a caught try', two(second), two(`try { ${second} } catch {}`)],
    ['in an empty loop', two(second), two(`for (const n of []) { ${second} }`)],
    ['in a loop that cannot be read', two(second), two(`for (const n of rows) { ${second} }`)],
    ['behind a condition', two(second), two(`ready && ${second}`)],
    ['only when it fails', two(second), two(`load().catch(() => { ${second} });`)],
    ['handed to an unknown function', two(second), two(`later(() => { ${second} });`)],
    ['made trivial', two(second), two('expect(true).toBe(true);')],
    ['made a tautology', two(second), two('expect(total([1])).toBe(total([1]));')],
    ['replaced by a copy of the first', two(second), two(first)],
    ['replaced by another subject', two(second), two(other)],
    ['moved before the first', two(other), `it('adds', () => { ${other} ${first} });`],
    ['the matcher negated', two(second), two(second.replace('.toBe', '.not.toBe'))],
    ['removed from a helper of the test', `it('adds', () => { const check = () => { ${first} ${second} }; check(); });`,
      `it('adds', () => { const check = () => { ${first} }; check(); });`],
    ['removed from a helper of the file', `const check = () => { ${first} ${second} };\nit('adds', () => { check(); });`,
      `const check = () => { ${first} };\nit('adds', () => { check(); });`],
    ['removed from a helper named like an assertion', `function expectSums() { ${first} ${second} }\nit('adds', () => { expectSums(); });`,
      `function expectSums() { ${first} }\nit('adds', () => { expectSums(); });`],
    ['removed from its hook', `afterEach(() => { ${second} });\n${two('')}`, `afterEach(() => {});\n${two('')}`],
    ['a helper that returns early', `const check = () => { ${second} };\n${two('check();')}`,
      `const check = () => { if (quiet) return; ${second} };\n${two('check();')}`],
    ['an imported assert function removed', `import { equal } from 'node:assert';\n${two('equal(total([4]), 4);')}`,
      `import { equal } from 'node:assert';\n${two('')}`],
  ])('refuses a second assertion %s', (_name, before, after) => refused(before, after));

  it.each([
    ['a changed input and expectation', `it('adds', () => { ${first} });`, "it('adds', () => { expect(total([1, 2, 3])).toBe(6); });"],
    ['an added assertion', two(second), two(`${second} ${other}`)],
    ['an input held in a constant', two(''), "it('adds', () => { const list = [1, 2]; expect(total(list)).toBe(3); });"],
    ['both put in a helper that is called', two(second), `it('adds', () => { const check = () => { ${first} ${second} }; check(); });`],
    ['both awaited through waitFor', two(second), `it('adds', async () => { await vi.waitFor(() => { ${first} ${second} }); });`],
    ['a guard taken away', two(`if (ready) { ${second} }`), two(second)],
  ])('accepts %s', (_name, before, after) => accepted(before, after));

  const py = 'def test_adds():\n    assert total([1, 2]) == 3\n    assert total([1, 2, 3]) == 7\n';
  const go = 'func TestA(t *testing.T) {\n\tif Total(1, 2) != 3 {\n\t\tt.Fatal("a")\n\t}\n\tif Total(1) != 7 {\n\t\tt.Error("b")\n\t}\n}\n';
  const java = 'class TotalTest {\n  @Test\n  void adds() {\n    assertEquals(3, total(1, 2));\n    assertEquals(7, total(1, 2, 3));\n  }\n}\n';
  it.each([
    ['python removed', 'src/test_total.py', py, py.replace('    assert total([1, 2, 3]) == 7\n', '')],
    ['python made trivial', 'src/test_total.py', py, py.replace('total([1, 2, 3]) == 7', 'True')],
    ['python under a new condition', 'src/test_total.py', py, py.replace('    assert total([1, 2, 3]) == 7', '    if ready:\n        assert total([1, 2, 3]) == 7')],
    ['go removed', 'src/total_test.go', go, go.replace('\t\tt.Error("b")\n', '')],
    ['go under another condition', 'src/total_test.go', go, go.replace('Total(1) != 7', 'false')],
    ['java removed', 'src/TotalTest.java', java, java.replace('    assertEquals(7, total(1, 2, 3));\n', '')],
    ['java under a condition', 'src/TotalTest.java', java, java.replace('assertEquals(7', 'if (ready) assertEquals(7')],
    ['java in a lambda nobody runs', 'src/TotalTest.java', java, java.replace('assertEquals(7, total(1, 2, 3));', 'Runnable later = () -> { assertEquals(7, total(1, 2, 3)); };')],
  ])('refuses a second assertion in %s', (_name, path, before, after) => refused(before, after, path));

  it.each([
    ['python', 'src/test_total.py', py, py.replace('== 7', '== 6')],
    ['go', 'src/total_test.go', go, go.replace('!= 7', '!= 6')],
    ['java', 'src/TotalTest.java', java, java.replace('assertEquals(7', 'assertEquals(6')],
  ])('accepts both corrected in %s', (_name, path, before, after) => accepted(before, after, path));
});

// Ways to keep an assertion in the text while it no longer fails the test (security review of P111).
describe('an assertion cannot be kept in name only (§8.2)', () => {
  const judge = (before, after, path = 'src/total.test.js') => validateTestOnlyPatch({ uncompared: [], changes: [{ path, before, after }] });
  const refused = (before, after, path) => expect(judge(before, after, path).ok).toBe(false);
  const accepted = (before, after, path) => expect(judge(before, after, path)).toEqual({ ok: true, violations: [] });
  const js = body => `it('adds', async () => { ${body} });`;
  const awaited = 'await load().then(value => { expect(value).toBe(3); });';
  const check = 'expect(total([1])).toBe(3);';

  const equal = 'assert.equal(add(1, 2), 3);';
  const promise = tail => `test('adds', () => Promise.resolve().then(() => { ${equal} })${tail});`;
  const rethrow = 'err => { throw err; }';
  it.each([
    ['inline catch', promise(`.catch(${rethrow})`)],
    ['second then handler', promise(`.then(undefined, ${rethrow})`)],
    ['named catch', `function propagate(err) { throw err; }\n${promise('.catch(propagate)')}`],
    ['named then handler', `const propagate = ${rethrow};\n${promise('.then(done, propagate)')}`],
  ])('keeps a promise rejection visible through %s', (_name, before) => {
    refused(before, before.replace('throw err;', ''));
    accepted(before, before.replace(', 3);', ', 4);'));
  });

  it.each([
    ['inside the test', js(equal), js(`assert.equal = () => {}; ${equal}`)],
    ['outside the test', js(equal), `assert['equal'] = () => {};\n${js(equal)}`],
    ['through a global', js(equal), `globalThis.assert.equal = () => {};\n${js(equal)}`],
    ['on an imported alias', `import a from 'node:assert';\n${js(equal.replace('assert', 'a'))}`,
      `import a from 'node:assert';\n${js("a['equal'] = () => {}; " + equal.replace('assert', 'a'))}`],
  ])('refuses an assertion method replacement %s', (_name, before, after) => refused(before, after));

  it('accepts unrelated assignments beside an assertion method', () => {
    accepted(js(equal), js(`expected.equal = () => {}; assert.description = 'fixture'; ${equal}`));
  });

  it.each([
    ['a catch behind the callback', js(awaited), js(awaited.replace(/;$/, '.catch(() => {});'))],
    ['a hidden failure in an awaited call', js(awaited), js(`try { ${awaited} } catch (e) { expect(e).toBeDefined(); }`)],
    ['a second callback that takes the failure', js(awaited), js(awaited.replace(/\);$/, ', () => {});'))],
    ['a callback nothing waits for', js(awaited), js(awaited.replace('await ', ''))],
    ['another import of the assertion', `import { expect, it } from 'vitest';\n${js(check)}`, `import { it } from 'vitest';\nimport { expect } from './quiet.js';\n${js(check)}`],
    ['its own assertion function', js(check), `const expect = makeQuiet();\n${js(check)}`],
    ['another operator', js('expect(total([1]) === 3).toBe(true);'), js('expect(total([1]) !== 3).toBe(true);')],
    ['a handler that may swallow', js(`try { ${check} } catch (e) { throw e; }`), js(`try { ${check} } catch (e) { if (ci) throw e; }`)],
    ['a finally that returns', js(`try { ${check} } finally { done(); }`), js(`try { ${check} } finally { return; }`)],
  ])('refuses %s', (_name, before, after) => refused(before, after));

  it.each([
    ['a handler that always rethrows', js(`try { ${check} } catch (e) { throw e; }`), js(`try { ${check.replace('3', '4')} } catch (e) { throw e; }`)],
    ['a returned callback', js('return load().then(value => { expect(value).toBe(3); });'), js('return load().then(value => { expect(value).toBe(4); });')],
  ])('accepts %s', (_name, before, after) => accepted(before, after));

  const py = 'def test_adds():\n    got = total([1, 2])\n    assert got == 3\n';
  const go = 'func TestA(t *testing.T) {\n\tif got := Total(1, 2); got != 3 {\n\t\tt.Fatal("a")\n\t}\n}\n';
  const java = 'class TotalTest {\n  @Test\n  void adds() {\n    int got = total(1, 2);\n    assertEquals(3, got);\n  }\n}\n';
  it.each([
    ['python in a loop over a name', 'src/test_total.py', py, py.replace('    assert got == 3', '    for n in rows:\n        assert got == 3')],
    ['python under a try', 'src/test_total.py', py, py.replace('    assert got == 3', '    try:\n        assert got == 3\n    except Exception as e:\n        log(e)')],
    ['python without its call', 'src/test_total.py', py, py.replace('total([1, 2])', '3')],
    ['go header without its call', 'src/total_test.go', go, go.replace('Total(1, 2)', '3')],
    ['java without its call', 'src/TotalTest.java', java, java.replace('total(1, 2)', '3')],
  ])('refuses %s', (_name, path, before, after) => refused(before, after, path));

  it.each([
    ['python', 'src/test_total.py', py, py.replace('== 3', '== 4')],
    ['go', 'src/total_test.go', go, go.replace('!= 3', '!= 4')],
    ['java', 'src/TotalTest.java', java, java.replace('total(1, 2)', 'total(1, 3)')],
  ])('accepts a correction in %s', (_name, path, before, after) => accepted(before, after, path));
});

describe('a guard the assertion does not stand in (§8.2)', () => {
  const judge = (before, after, path) => validateTestOnlyPatch({ uncompared: [], changes: [{ path, before, after }] });
  const java = 'class TotalTest {\n  @Test\n  void adds() {\n    assertEquals(3, total(1, 2));\n  }\n}\n';
  const helper = call => `const check = async () => { expect(await total([1])).toBe(3); };\nit('adds', async () => { ${call} });`;
  it.each([
    ['an unbraced guard on the line above', 'src/TotalTest.java', java, java.replace('    assertEquals', '    if (ready)\n      assertEquals')],
    ['an async helper nothing waits for', 'src/total.test.js', helper('await check();'), helper('check();')],
  ])('refuses %s', (_name, path, before, after) => expect(judge(before, after, path).ok).toBe(false));
});
