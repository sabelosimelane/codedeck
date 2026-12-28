const LONGEST_MS = 86_400_000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const isPieceId = value => typeof value === 'string' && /^P(0|[1-9]\d*)$/.test(value);
const oneLine = (value, most) => typeof value === 'string' && value.trim() !== '' && value.length <= most
  && !/[\x00-\x1f\x7f]/.test(value);

export function checkedEstimate(value, requireField) {
  requireField(object(value), 'estimate');
  const need = (condition, name) => requireField(condition, 'estimate.' + name);
  const { basis, work, exclusive, output, stop } = value;
  need(object(basis), 'basis');
  need(['comparable', 'judgement', 'unknown'].includes(basis.kind), 'basis.kind');
  need(basis.kind === 'unknown' ? basis.evidence === null : oneLine(basis.evidence, 300), 'basis.evidence');
  need(Array.isArray(work) && work.length >= 1 && work.length <= 30, 'work');
  const result = { basis: { kind: basis.kind, evidence: basis.evidence } };
  result.work = Array.from(work, (one, index) => {
    need(object(one), `work[${index}]`);
    need(isPieceId(one.piece), `work[${index}].piece`);
    need(positive(one.ms) && one.ms <= LONGEST_MS, `work[${index}].ms`);
    return { piece: one.piece, ms: one.ms };
  });
  need(new Set(result.work.map(one => one.piece)).size === work.length, 'work');
  for (const key of ['startupMs', 'briefingMs', 'integrationMs', 'verificationMs']) {
    need(count(value[key]) && value[key] <= LONGEST_MS, key);
    result[key] = value[key];
  }
  need(Array.isArray(exclusive) && exclusive.length <= 10, 'exclusive');
  result.exclusive = Array.from(exclusive, (one, index) => {
    need(object(one), `exclusive[${index}]`);
    need(oneLine(one.resource, 40), `exclusive[${index}].resource`);
    need(Array.isArray(one.pieces) && one.pieces.length >= 2 && one.pieces.length <= 30 && one.pieces.every(isPieceId)
      && new Set(one.pieces).size === one.pieces.length, `exclusive[${index}].pieces`);
    return { resource: one.resource, pieces: [...one.pieces] };
  });
  need(oneLine(output, 200), 'output');
  need(oneLine(stop, 200), 'stop');
  return { ...result, output, stop };
}
