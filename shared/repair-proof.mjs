// Accepted test results have the same meaning at the CLI and journal boundaries.
// Callers supply their own field-aware error, including only safe record identity.
export function validateRepairProof(value, check) {
  const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const duration = ms => Number.isSafeInteger(ms) && ms >= 0;
  check(object(value), 'proof');
  const { ruleId, testMs } = value;
  check(typeof ruleId === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(ruleId), 'ruleId');
  check(duration(testMs), 'testMs');
  check(Array.isArray(value.cases) && value.cases.length >= 3, 'cases');
  const names = new Set();
  let ms = 0;
  const cases = Array.from(value.cases, (item, i) => {
    const field = 'cases[' + i + ']';
    check(object(item), field);
    const { name, before, after, durationMs } = item;
    check(typeof name === 'string' && name.trim().length > 0 && name.length <= 120 &&
      !/[\x00-\x1f\x7f]/.test(name) && !names.has(name), field + '.name');
    names.add(name);
    check(before === 'fail' || (i > 0 && before === 'pass'), field + '.before');
    check(after === 'pass', field + '.after');
    check(duration(durationMs), field + '.durationMs');
    check(Object.keys(item).length === 4, field + ' fields');
    ms += durationMs;
    return { name, before, after, durationMs };
  });
  check(cases.some(item => item.before === 'pass'), 'cases failure and control');
  check(ms === testMs, 'testMs sum');
  return { ruleId, testMs, cases };
}
