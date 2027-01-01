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

  async function work(signal) {
    let outcome;
    try {
      do {
        waiting = false;
        try {
          outcome = await crew.advance(signal);
        } finally {
          // A brief received during a quota wait can be consumed by this very advance.
          if (waiting && !signal.aborted) waiting = crew.hasPendingInput();
        }
      } while (waiting && !signal.aborted);
    } catch (error) {
      if (signal.aborted) return;
      onError(error);
      // The terminal leaves `working` only by a report or a question, and the host waits for one.
      outcome = {
        status: 'needs_input',
        questions: [{
          question: `The crew stopped: ${error?.message || error}`.slice(0, 1000),
          recommended: 'Fix what is named, then answer here and the crew goes on.',
        }],
      };
    }
    // Paused or stopped: the terminal no longer takes a report.
    if (signal.aborted) return;
    if (outcome.status === 'needs_input') session.ask(outcome.questions);
    else session.report(outcome.status);
  }

  function start() {
    if (running || stopped) return;
    controller = new AbortController();
    const { signal } = controller;
    running = work(signal).catch(onError).finally(() => {
      running = null;
      if (waiting) start();
    });
  }

  function give(input) {
    if (stopped) return;
    crew.post(input);
    waiting = true;
    start();
  }

  function pause() {
    waiting = false;
    controller?.abort();
  }

  return {
    brief: ({ brief: received }) => {
      const { link, ...input } = parseBrief(received);
      give({ type: 'brief', ...input, ...(link && { link }) });
    },
    correction: ({ text }) => give({ type: 'correction', text }),
    answer: ({ text }) => give({ type: 'answer', text }),
    pause,
    stop: () => {
      stopped = true;
      pause();
    },
    /** Resolves when the work under way has ended. */
    settled: () => running ?? Promise.resolve(),
  };
}
