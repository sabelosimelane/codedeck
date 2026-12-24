// What a driven terminal is published as. Between two prompts its agent stands idle, but its work is
// not done and nobody should be called: that pause is shown as work. Everything else stays as read.
// The driver itself, the status cache and workflows go on using the raw reading.
const PAUSES = ['agent_prompt_idle', 'agent_marker_stale'];

/**
 * `driving(sessionId)` answers `{ incarnationId, agentCli }` of the driver at work in the terminal, or
 * null. One that asked its owner is not at work: that pause is the owner's, so it is published as read.
 */
export function createDriverProjection({ driving }) {
  if (typeof driving !== 'function') throw new Error('terminal driver projection: driving must be a function');

  const covers = (driver, incarnationId, { executionStatus, executionReason, agentCli, needsInput }) => driver !== null
    && driver.incarnationId === incarnationId && driver.agentCli === agentCli
    && executionStatus === 'idle' && PAUSES.includes(executionReason) && needsInput === false;

  return {
    /**
     * Call this before a terminal is read, and the result with what was read. A reading that began
     * while the terminal was driven may be older than the driver's last Enter, so the pause it shows
     * does not count as the end of the work, even when the driver has stopped by now.
     */
    reading(sessionId) {
      const before = driving(sessionId);
      return (incarnationId, execution) => (covers(before ?? driving(sessionId), incarnationId, execution)
        ? { ...execution, executionStatus: 'running', executionReason: 'driver_active' }
        : execution);
    },
  };
}
