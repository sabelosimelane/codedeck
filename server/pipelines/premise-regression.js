import { MAX_REPAIR_PATH } from './repair-evidence.js';
import { unfencedLines } from './verifier-repairs.js';

// The developer attempt identifies the handoff. The numbers after the pipe
// identify failed Verify attempts, which need not be contiguous or in sync.
function requiredRecords(families, attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('Expected a positive developer attempt');
  if (!Array.isArray(families)) throw new TypeError('Expected an array of recurring families');
  const records = new Map();
  for (const [i, family] of families.entries()) {
    function requireField(ok, field) {
      if (!ok) throw new TypeError(`Invalid families[${i}].${field} for developer attempt ${attempt}`);
    }
    requireField(family && typeof family === 'object' && !Array.isArray(family), 'family');
    const {key, task, location, attempts, checkIds} = family;
    requireField(typeof task === 'string' && /^[\w.-]{1,64}$/.test(task), 'task');
    requireField(typeof location === 'string' && location.length <= MAX_REPAIR_PATH &&
      location.split('/').every(part => /^[\p{L}\p{N}._@+-]+$/u.test(part) && part !== '.' && part !== '..'), 'location');
    const design = `DESIGN ${attempt} ${key}`;
    requireField(key === task + '@' + location && !records.has(design), 'key');
    requireField(Array.isArray(attempts) && attempts.length >= 2 && [...attempts].every((n,j) =>
      Number.isSafeInteger(n) && n > (j === 0 ? 0 : attempts[j-1])), 'attempts');
    requireField(Array.isArray(checkIds) && checkIds.length && new Set(checkIds).size === checkIds.length &&
      [...checkIds].every(id => typeof id === 'string' && /^(?=.{1,64}$)[\w.-]+(?:#[1-9]\d*)?$/.test(id)), 'checkIds');
    if (Object.hasOwn(family,'variants')) {
      const {variants} = family;
      requireField(Array.isArray(variants) && variants.length === attempts.length &&
        [...variants].every(names => Array.isArray(names) && names.length === new Set(names).size &&
          [...names].every(name => typeof name === 'string' && name.trim() && name.length <= 120 &&
            !/[\x00-\x1f\x7f\u2028\u2029]/.test(name))), 'variants');
    }
    const tests = new Map();
    records.set(design, {form:design + ' | <root cause> | <design change>', checkIds});
    function request(scope, probe) {
      const prefix = `REGRESSION ${attempt} ${key} | ${scope}`;
      records.set(prefix, {form:prefix + ' | <test name> | passed', tests, probe});
    }
    for (const [index, round] of attempts.entries()) {
      const probes = family.variants?.[index];
      // Earlier handoffs can predate CASES or explicitly have no other case.
      if (!probes?.length) request(round);
      else probes.forEach((name,j) => request(j === 0 ? round : round + '.' + (j+1), name));
    }
    request('control');
  }
  return records;
}

export function regressionInstructions(families, attempt) {
  const records = requiredRecords(families, attempt);
  if (!records.size) return '';
  const lines = [
    '\nDo a design review before editing. Trace the recurring rule across previous Verify notes, callers and inputs. Explain why earlier repairs missed it and change the design to enforce the rule.',
    'Write targeted tests covering every failed variant and a valid control. Reproduce the failure before fixing it. Leave full verification to the workflow verifier.',
    'In your handoff give the targeted command and result. Fill in each line below outside code fences. For each distinct case name a passing test or parameterized case. Reuse its test if the exact case recurs. Decimal suffixes identify additional cases in the same Verify round. Use a separate positive control. Use at most 1000 characters per field and omit pipes.',
  ];
  for (const {form, checkIds, probe} of records.values()) {
    if (checkIds) lines.push('Cover all current checks including ' + checkIds.join(', '));
    if (probe) lines.push('Recorded case ' + JSON.stringify(probe));
    lines.push(form);
  }
  return lines.join('\n') + '\n';
}

function meaningful(value) {
  return value.length > 0 && value.length <= 1000 && !/^(?:<.*>|passed|failed|n\/a|none|todo)$/i.test(value);
}

// This checks the structure and coverage of developer-reported evidence.
// The verifier remains responsible for independently checking the tests.
export function validateRegression(content, families, attempt) {
  if (typeof content !== 'string') throw new TypeError('Expected developer note content');
  const required = requiredRecords(families, attempt);
  if (!required.size) return null;
  const seen = new Set();
  for (const raw of unfencedLines(content)) {
    const line = raw.trimStart();
    if (!/^(DESIGN|REGRESSION)(?:\s|$)/.test(line)) continue;
    const [heading, scope, ...rest] = line.split('|').map(field => field.trim());
    const prefix = heading.startsWith('DESIGN') ? heading : heading + ' | ' + scope;
    const record = required.get(prefix);
    if (!record) return `Use each requested DESIGN and REGRESSION line exactly once for developer attempt ${attempt}.`;
    if (seen.has(prefix)) return 'Duplicate handoff line for ' + prefix;
    const [first, second] = record.tests ? rest : [scope, ...rest];
    if (/[\x00-\x1f\x7f]/.test(line) || rest.length !== (record.tests ? 2 : 1)
      || !meaningful(first) || (record.tests ? second !== 'passed' : !meaningful(second)))
      return 'Complete the handoff line ' + record.form;
    if (record.tests) {
      if (record.tests.has(first) && (!record.probe || record.tests.get(first) !== record.probe)) return 'Give a distinct passing test or case for ' + prefix;
      record.tests.set(first,record.probe);
    }
    seen.add(prefix);
  }
  for (const [prefix,record] of required) {
    if (!seen.has(prefix)) return 'Missing handoff line ' + record.form;
  }
  return null;
}
