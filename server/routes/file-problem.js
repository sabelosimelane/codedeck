import { randomUUID } from 'node:crypto';

export function sendProblem(req, res, status, message, extra = {}) {
  const traceId = randomUUID();
  console.warn('File request refused', req.path, status, traceId, extra.errors?.map(e => e.field));
  return res.status(status).set('X-Trace-Id', traceId).type('application/problem+json').json({
    timestamp: new Date().toISOString(), status, error: message, message, path: req.path, traceId, ...extra,
  });
}
