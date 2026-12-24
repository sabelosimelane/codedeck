// Which terminals are being closed right now. Nothing is typed, asked or decided for them, and
// their drivers end only once the terminal is confirmed gone.

/** One terminal can be asked to close more than once at a time: it is fenced until the last one is over. */
export function createClosingFence() {
  const closings = new Map();
  function over(sessionId) {
    const left = (closings.get(sessionId) ?? 0) - 1;
    if (left < 0) throw new Error(`terminal driver closing: ${sessionId} was not being closed`);
    if (left === 0) closings.delete(sessionId);
    else closings.set(sessionId, left);
  }

  return {
    isClosing: sessionId => closings.has(sessionId),
    /** What the terminal deleter calls: `closing`, then either `closed` or `kept`. */
    hooks(engine) {
      for (const method of ['settled', 'sessionClosed', 'sessionKept']) if (typeof engine?.[method] !== 'function') throw new Error(`terminal driver closing: engine.${method} must be a function`);
      return {
        /** Fences the terminal at once; resolves when a write tmux already has is over. */
        async closing(sessionId) {
          closings.set(sessionId, (closings.get(sessionId) ?? 0) + 1);
          await engine.settled(sessionId);
        },
        closed(sessionId) {
          over(sessionId);
          engine.sessionClosed(sessionId);
        },
        kept(sessionId) {
          over(sessionId);
          engine.sessionKept(sessionId);
        },
      };
    },
  };
}
