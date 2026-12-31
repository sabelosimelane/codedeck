// The driver's own log lines, written after what they report was committed. They carry identifiers
// and fixed words only, never an objective, a prompt, a message or terminal text.
// What is logged beside a failed check is counted, never quoted: a row or a prompt must not reach the log.
function counts(differed) {
  if (differed === null) return {};
  for (const [field, value] of Object.entries(differed)) {
    if (value !== null && !Number.isSafeInteger(value)) throw new Error(`terminal driver events field ${field}: must be a whole number or null`);
  }
  return differed;
}

export function createDriverEvents(logger) {
  for (const level of ['info', 'warn', 'error']) {
    if (typeof logger?.[level] !== 'function') throw new Error(`terminal driver events: logger.${level} must be a function`);
  }
  return {
    started: (driver, traceId) => logger.info('driver.started', { driverId: driver.id, sessionId: driver.sessionId, time: driver.createdAt, traceId }),
    stopped: (driver, traceId) => logger.info('driver.stopped', { driverId: driver.id, sessionId: driver.sessionId, stopReason: driver.stopReason, time: driver.stoppedAt, traceId }),
    /** A turn that was written or settled just now. `status` is what the row says after the commit. */
    turn: (driver, { seq, action, status }, traceId) => logger.info('driver.turn', { driverId: driver.id, sessionId: driver.sessionId, seq, action, status, time: new Date().toISOString(), traceId }),
    /** The driver asked its owner, and stays on. */
    blocked: (driver, traceId = null) => logger.info('driver.blocked', { driverId: driver.id, sessionId: driver.sessionId, seq: driver.question.seq, time: new Date().toISOString(), traceId }),
    /** Its agent works again after the question with this number. `by` says what settled it: the `owner`, or only the `work`. */
    resumed: (driver, seq, by) => logger.info('driver.resumed', { driverId: driver.id, sessionId: driver.sessionId, seq, by, time: new Date().toISOString(), traceId: null }),
    /** Draft progress is untrusted terminal data. Only its kind and counts may leave the reader. */
    echo(driver, { inputKind, ...reading }) {
      if (!['empty', 'draft', 'scrolled', 'unreadable'].includes(inputKind)) throw new Error('terminal driver events: unknown inputKind');
      logger.info('driver.echo', {
        driverId: driver.id, sessionId: driver.sessionId, agentCli: driver.agentCli, seq: driver.lastSeq,
        inputKind, ...counts(reading), time: new Date().toISOString(),
      });
    },
    /**
     * The typed line of this turn was not proved, so Enter was not pressed. `by` is the check that failed: `reading`,
     * `stop` (before typing) or one of doubtAboutTyped. For those, `differed` is what `whatDiffered` counted between
     * the reading before the line was typed and the one after it.
     */
    doubted: (driver, seq, by, differed = null) => logger.warn('driver.input_doubted', { driverId: driver.id, sessionId: driver.sessionId, seq, by, ...counts(differed), time: new Date().toISOString() }),
    /** A question of the owner about the session was answered, or not. Never what was asked or said. */
    chat: (driver, { seq, status, failure }, traceId) => logger.info('driver.chat', { driverId: driver.id, sessionId: driver.sessionId, seq, status, failure, time: new Date().toISOString(), traceId }),
    discarded: driver => logger.warn('driver.discarded', { driverId: driver.id, sessionId: driver.sessionId, count: driver.discardCount, time: new Date().toISOString() }),
    /** Something the engine needs did not answer. Only the kind of error: its message can quote terminal text. */
    fault: (driver, operation, error) => logger.error('driver.fault', { driverId: driver.id, sessionId: driver.sessionId, operation, fault: error.name, time: new Date().toISOString() }),
    storageFault: ({ driverId, field }, traceId) => logger.error('driver.storage_fault', { driverId, field, time: new Date().toISOString(), traceId }),
  };
}
