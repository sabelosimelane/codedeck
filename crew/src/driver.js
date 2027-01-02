/** The terminal program's driver: hands what arrives to the crew, and the crew's outcome to the host. */
import { parseBrief } from './turn-origin.js';
import { demand } from './guard.js';

export function createCrewDriver(crew, session, { onError = error => process.stderr.write(`codedeck-crew: ${error?.message || error}\n`) } = {}) {
  for (const name of ['post', 'advance', 'hasPendingInput']) demand(typeof crew?.[name] === 'function', `createCrewDriver: the crew has no ${name} function`);
  for (const name of ['report', 'ask']) demand(typeof session?.[name] === 'function', `createCrewDriver: the session has no ${name} function`);
  demand(typeof onError === 'function', 'createCrewDriver: onError must be a function');

  let running = null;
  let controller = null;
  let waiting = false;
  let stopped = false;
  let identifier;
  let timer;

  function quotaDelay() {
    if (!crew.parkedQuotaDelay || !session.resumeQuota) return null;
    const delay = crew.parkedQuotaDelay();
    demand(delay === null || (Number.isSafeInteger(delay) && delay >= 0), 'crew: invalid quota delay');
    return delay;
  }

  // A timer is a hint. Recheck the live board and terminal before leaving the question.
  function schedule(signal, pass, delay) {
    timer = setTimeout(() => {
      if (signal.aborted || stopped || running || pass !== identifier) return;
      try {
        const next = quotaDelay();
        if (next === null) return;
        if (next > 0) schedule(signal, pass, next);
        else if (session.resumeQuota(pass)) start(true);
      } catch (error) { onError(error); }
    }, Math.min(delay, 2 ** 31 - 1));
  }

  async function work(signal, resumed) {
    let outcome;
    let delay = null;
    try {
      do {
        waiting = false;
        try {
          outcome = await crew.advance(signal);
        } finally {
          // A brief received during a quota wait can be consumed by this very advance.
          if (waiting && !signal.aborted) waiting = crew.hasPendingInput();
        }
        if (!signal.aborted && !waiting && outcome.status === 'needs_input') {
          delay = quotaDelay();
          // If a colleague is ready already, hand off once before emitting any question.
          if (!resumed && delay === 0) {
            resumed = true;
            waiting = true;
          }
        }
      } while (waiting && !signal.aborted);
    } catch (error) {
      if (signal.aborted) return;
      onError(error);
      // The terminal leaves `working` only by a report or a question, and the host waits for one.
      // Declare the fatal stop on the board when writable so Adaptive workflows recognize it as a bound question.
      if (typeof crew.askFatal === 'function') {
        try {
          outcome = crew.askFatal(error);
        } catch (boardError) {
          onError(boardError);
        }
      }
      if (!outcome) {
        outcome = {
          status: 'needs_input',
          questions: [{
            question: `The crew stopped: ${error?.message || error}`.slice(0, 1000),
            recommended: 'Fix what is named, then answer here and the crew goes on.',
          }],
        };
      }
    }
    // Paused or stopped: the terminal no longer takes a report.
    if (signal.aborted) return;
    if (outcome.status === 'needs_input') {
      if (delay > 0) schedule(signal, identifier, delay);
      session.ask(outcome.questions);
    }
    else session.report(outcome.status);
  }

  function start(resumed = false) {
    if (running || stopped) return;
    controller = new AbortController();
    const { signal } = controller;
    running = work(signal, resumed).catch(onError).finally(() => {
      running = null;
      if (waiting) start();
    });
  }

  function give(input, pass) {
    if (stopped) return;
    clearTimeout(timer);
    identifier = pass;
    crew.post(input);
    waiting = true;
    start();
  }

  function pause() {
    clearTimeout(timer);
    waiting = false;
    controller?.abort();
  }

  return {
    brief: ({ brief: received, identifier }) => {
      const { link, ...input } = parseBrief(received);
      give({ type: 'brief', ...input, ...(link && { link }) }, identifier);
    },
    correction: ({ text, identifier }) => give({ type: 'correction', text }, identifier),
    answer: ({ text, identifier }) => give({ type: 'answer', text }, identifier),
    pause,
    stop: () => {
      stopped = true;
      pause();
    },
    /** Resolves when the work under way has ended. */
    settled: () => running ?? Promise.resolve(),
  };
}
