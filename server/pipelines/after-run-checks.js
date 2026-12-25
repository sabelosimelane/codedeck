import { LEFT_TO_A_PERSON } from '../../shared/workflow-capabilities.mjs';

/**
 * What a finished run leaves for its owner to check. A run never waits for these: they are the checks
 * no agent could settle, from its last completion decision, and those left to a person that the Run
 * workflow dialog named before the start. Each is `{ id, label, reason }`; none was counted as passed.
 */
export function afterRunChecks({ status, closure, snapshot }) {
  if (typeof status !== 'string' || !status) throw new TypeError('after-run checks: status must be a run status');
  if (status !== 'complete') return [];
  const { requirements = [], dependencies = [] } = snapshot?.body ?? {};
  const names = new Map([...requirements.map(({ id, excerpt }) => [id, excerpt]), ...dependencies.map(({ id, label }) => [id, label])]);
  const open = (closure?.unverified ?? []).map(({ id, reason }) => ({ id, label: names.get(id) ?? id, reason }));
  const listed = new Set(open.map(({ id }) => id));
  const announced = dependencies
    .filter(({ id, critical, check }) => !critical && check === LEFT_TO_A_PERSON && !listed.has(id))
    .map(({ id, label, source }) => ({ id, label, reason: `Left to a person in ${source}.` }));
  return [...open, ...announced];
}
