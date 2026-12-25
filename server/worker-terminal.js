/** A worker exists only while its coordinator owns the turn. Each turn gets a new random suffix. */
export function workerParent(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || /[\x00-\x1f\x7f]/.test(sessionId)) {
    throw new Error('Expected a nonempty terminal session name without control characters');
  }
  return /^(.+-\d+)-worker-m[1-9]\d*-[0-9a-f]{8}$/.exec(sessionId)?.[1] ?? null;
}
