const WORDS = {
  incomplete: 'Incomplete',
  evaluating: 'Evaluating',
  stale: 'Out of date',
  not_evaluated: 'Not evaluated',
  too_few_cases: 'Too few cases',
};

export function shortEvalDuration(ms) {
  const minutes = Math.round(ms / 60_000);
  return minutes > 0 ? `${minutes}m` : `${Math.round(ms / 1000)}s`;
}

export function qualificationWords(row) {
  if (!row) return WORDS.not_evaluated;
  if (row.qualification === 'qualified') return `Qualified · ${shortEvalDuration(row.totalMedianActiveMs)}`;
  if (row.qualification === 'failed') return `Failed ${row.casesTotal - row.casesPassed} of ${row.casesTotal}`;
  const words = WORDS[row.qualification];
  if (!words) throw new TypeError('Unknown eval qualification');
  return words;
}

export function qualificationFor(rows, role, agentId, effort) {
  const matching = rows.filter(row => row.role === role && row.agentId === agentId);
  return matching.find(row => row.effort === (effort || null))
    ?? matching.find(row => row.qualification === 'too_few_cases');
}
