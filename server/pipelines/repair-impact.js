import { repairFindings } from './repair-evidence.js';

export const MAINTENANCE_STOP = 'Two repair rounds reported only test or evidence issues. Inspect the findings before resuming. Final checks are still required.';

/** How each repair of this attempt is classified by its IMPACT line: product, test or evidence. */
export function repairImpacts(note, attempt) {
  const ids = new Set(repairFindings(note, attempt).map(line => line.split(' | ')[0]));
  const classified = new Map();
  for (const line of note.split(/\r?\n/)) {
    if (!/^IMPACT(?:\s|$)/.test(line)) continue;
    const fields = /^IMPACT ([1-9]\d*) (\S+) (product|test|evidence)$/.exec(line);
    if (!fields || !Number.isSafeInteger(Number(fields[1])) || Number(fields[1]) > attempt)
      throw new Error('IMPACT requires attempt, repair ID and product, test or evidence');
    if (Number(fields[1]) < attempt) continue;
    const [, , id, impact] = fields;
    if (!ids.has(id) || classified.has(id)) throw new Error('IMPACT requires a unique current REPAIR ID');
    classified.set(id, impact);
  }
  return classified;
}

export function onlyMaintenance(note, attempt) {
  const ids = new Set(repairFindings(note, attempt).map(line => line.split(' | ')[0]));
  const classified = repairImpacts(note, attempt);
  return ids.size > 0 && [...ids].every(id => classified.has(id) && classified.get(id) !== 'product');
}
