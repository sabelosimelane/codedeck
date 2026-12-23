import { repairFindings } from './repair-evidence.js';
import { repairImpacts } from './repair-impact.js';

// A repair that fixes the one case Verify happened to find sends the next case of the same rule
// to the next round. The limit keeps the probing inside that rule: the whole change is reviewed once.
export const MAX_REPAIR_CASES = 6;
const MAX_RULE = 300;
const MAX_CASE = 120;
const MALFORMED = 'CASES requires the current attempt, a repair ID, the rule and its cases';

function requireAttempt(attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Repair cases require a positive attempt');
}

/**
 * What asks Verify for the CASES lines. This exact text is in the persisted command of every
 * attempt that was asked, which is how an attempt started before it is told apart after a restart.
 */
export function repairCasesInstruction(attempt) {
  requireAttempt(attempt);
  return `\nBefore you write a REPAIR for a product defect, name the rule that broke and probe the other inputs that reach the same rule: the other values of the field that decides it, and the other callers of the same function. Probe at most ${MAX_REPAIR_CASES} cases with the reported one, the likeliest first, and stay within that rule: this is not a wider review. Record them on one line of your note: CASES ${attempt} <check-id> | <the rule> | <reported case>=fail; <other case>=<pass|fail>. When no other input reaches the rule: CASES ${attempt} <check-id> | <the rule> | none: <why>. A REPAIR for the same defect as another writes none: same rule as <that check-id>. Keep every failing case under that one check ID: its REPAIR line, its patch and the tests it names must cover them all.`;
}

// Control characters are checked before trimming, so one at a field's edge is not trimmed away.
function words(id, field, raw, max) {
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error(`CASES ${id} ${field} contains a control character`);
  const value = raw.trim();
  if (value.length > max) throw new Error(`CASES ${id} ${field} is ${value.length} characters; the limit is ${max}`);
  return value;
}

function parseCases(id, raw) {
  const form = `CASES ${id} lists its cases as <case>=<pass|fail>; <case>=<pass|fail>, or none: <why>`;
  const cases = raw.split(';').map(entry => {
    const at = entry.lastIndexOf('=');
    if (at < 0) throw new Error(form);
    const outcome = entry.slice(at + 1).trim();
    const name = words(id, 'case', entry.slice(0, at), MAX_CASE);
    if (!name || (outcome !== 'pass' && outcome !== 'fail')) throw new Error(form);
    return { name, outcome };
  });
  if (cases.length < 2 || cases.length > MAX_REPAIR_CASES)
    throw new Error(`CASES ${id} lists ${cases.length}: give 2 to ${MAX_REPAIR_CASES} cases with the reported one, or none: <why>`);
  if (new Set(cases.map(item => item.name)).size !== cases.length) throw new Error(`CASES ${id} names a case twice`);
  if (!cases.some(item => item.outcome === 'fail')) throw new Error(`CASES ${id} needs the reported case as fail`);
  return cases;
}

/**
 * The rule and the probed cases of each repair of this attempt, in the order of the note.
 * Throws on a line it cannot read and, unless `complete` is false, when a repair that is not
 * test or evidence maintenance has no line. Only the form is checked: the probing is the agent's.
 */
export function repairCases(note, attempt, { complete = true } = {}) {
  if (typeof complete !== 'boolean') throw new TypeError('Repair cases: complete must be a boolean');
  // Checks the note and the attempt as well.
  const ids = repairFindings(note, attempt).map(line => line.split(' | ')[0]);
  const found = new Map();
  for (const line of note.split(/\r?\n/)) {
    if (!/^CASES(?:\s|$)/.test(line)) continue;
    const head = /^CASES ([1-9]\d*) (\S+)\s*\|(.*)$/.exec(line);
    if (!head || !Number.isSafeInteger(Number(head[1])) || Number(head[1]) > attempt) throw new Error(MALFORMED);
    if (Number(head[1]) < attempt) continue;
    const id = head[2];
    if (!ids.includes(id) || found.has(id)) throw new Error('CASES requires a unique current REPAIR ID');
    const at = head[3].indexOf('|');
    if (at < 0) throw new Error(MALFORMED);
    const rule = words(id, 'rule', head[3].slice(0, at), MAX_RULE);
    if (!rule) throw new Error(`CASES ${id} requires the rule that broke`);
    const rest = head[3].slice(at + 1);
    const none = /^\s*none:(.*)$/.exec(rest);
    if (none) {
      const reason = words(id, 'reason', none[1], MAX_RULE);
      if (!reason) throw new Error(`CASES ${id} none: requires a reason`);
      found.set(id, { id, rule, none: reason, cases: [] });
    } else {
      found.set(id, { id, rule, none: null, cases: parseCases(id, rest) });
    }
  }
  if (complete) {
    const impacts = repairImpacts(note, attempt);
    const missing = ids.filter(id => !found.has(id) && (!impacts.has(id) || impacts.get(id) === 'product'));
    if (missing.length) throw new Error('Add a CASES line for each product REPAIR: ' + missing.join(', '));
  }
  return [...found.values()];
}

/**
 * What Develop is told when Verify recorded cases: where the lines are and what to do with them.
 * The lines stay in the note. Copied into the prompt, a round with many repairs could outgrow it.
 */
export function repairCasesDispatch(cases, notePath) {
  if (!Array.isArray(cases)) throw new TypeError('Repair cases dispatch requires a list of cases');
  if (typeof notePath !== 'string' || !notePath.trim() || /[\x00-\x1f\x7f]/.test(notePath))
    throw new TypeError('Repair cases dispatch requires the note path of the lines');
  if (!cases.length) return '';
  return `\n${cases.length} of these repairs ${cases.length === 1 ? 'has' : 'have'} a CASES line in ${notePath}: the rule that broke and the cases of it that Verify probed. Fix the rule where it is decided, not only the reported case. First add a regression test for every listed case, passing ones included. This takes precedence over applying a patch as written: when a patch leaves a listed failing case failing, widen the fix and say so in your note. A further case of the same rule that you find gets its test too; do not widen beyond the rule.`;
}
