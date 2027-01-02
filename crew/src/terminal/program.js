/**
 * The crew's terminal program: reads the input, moves the states, draws the screen and sends the
 * status reports. What does the work is a driver:
 *
 *   createDriver(session) → { brief, correction, answer, pause, stop }
 *   session: report('complete'|'continue'), ask(questions), event(text), counts({ members, piecesDone, piecesTotal })
 */
import { createInputReader } from './input-reader.js';
import { createReporter } from './reports.js';
import { createScreen } from './screen.js';
import { initialState, transition } from './states.js';

const DRIVER = ['brief', 'correction', 'answer', 'pause', 'stop'];
const REDRAW_MS = 5000;

/** Runs until the owner leaves; resolves then, and rejects when the program or its driver fails. */
export function runTerminal({ input, output, version, createDriver }) {
  if (!input?.isTTY || typeof input.setRawMode !== 'function') throw new Error('the crew needs a terminal for its input');
  if (typeof output?.write !== 'function') throw new TypeError('runTerminal: output must be a stream');
  if (typeof createDriver !== 'function') throw new TypeError('runTerminal: createDriver must be a function');

  const write = text => output.write(text);
  const screen = createScreen({ write, version });
  const reporter = createReporter({ write });
  const reader = createInputReader();
  let state = initialState();
  let counts = { members: 0, piecesDone: 0, piecesTotal: 0 };
  let workedMs = 0;
  let workingSince = null;
  let redraw = null;
  let settle;
  let fail;
  const done = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  let driver;
  let over = false;

  const view = () => ({
    mode: state.mode,
    ...counts,
    minutes: Math.floor((workedMs + (workingSince === null ? 0 : Date.now() - workingSince)) / 60_000),
  });

  function release() {
    over = true;
    clearInterval(redraw);
    reporter.close();
    write('\x1b[?2004l\r\n');
    input.setRawMode(false);
    input.pause?.();
  }

  function leaveWith(error) {
    if (over) return;
    release();
    if (error) fail(error);
    else settle();
  }

  /** Keeps the working time and the timer in step with the mode. */
  function follow() {
    if (state.mode === 'working' && workingSince === null) {
      workingSince = Date.now();
      redraw = setInterval(() => { screen.show(view()); screen.tick(); }, REDRAW_MS);
    } else if (state.mode !== 'working' && workingSince !== null) {
      workedMs += Date.now() - workingSince;
      workingSince = null;
      clearInterval(redraw);
    }
    reporter.set(state.mode);
  }

  const HANDLERS = {
    clear: () => screen.clear(),
    refuse: ({ reason }) => screen.print([reason]),
    signal: signal => screen.signal(signal, view()),
    brief: ({ brief, identifier, round }) => {
      if (round === 'new') workedMs = 0;
      screen.print([`${round === 'new' ? 'Round started' : 'Round continued'} with a new brief.`]);
      driver.brief({ brief, identifier, round });
    },
    correction: ({ text, identifier }) => driver.correction({ text, identifier }),
    answer: ({ text, identifier }) => driver.answer({ text, identifier }),
    pause: () => { screen.print(['Paused. The next prompt continues the round.']); driver.pause(); },
    leave: () => { driver.stop(); leaveWith(); },
  };

  function dispatch(event) {
    if (over) return;
    try {
      const result = transition(state, event);
      state = result.state;
      follow();
      for (const effect of result.effects) {
        // The signal is drawn together with the mode it leaves the screen in.
        if (over) return;
        if (effect.type !== 'signal') screen.show(view());
        HANDLERS[effect.type](effect);
      }
      if (!over) screen.show(view());
    } catch (error) {
      leaveWith(error);
    }
  }

  const session = {
    report: status => dispatch({ type: 'reported', status }),
    ask: questions => dispatch({ type: 'asked', questions }),
    resumeQuota: identifier => {
      if (reader.hasDraft()) return false;
      const before = state;
      dispatch({ type: 'resumeQuota', identifier });
      return !over && before !== state && state.mode === 'working';
    },
    event: text => {
      if (!over) screen.print([text]);
    },
    counts: given => {
      for (const field of ['members', 'piecesDone', 'piecesTotal']) {
        if (!Number.isSafeInteger(given?.[field]) || given[field] < 0) throw new Error(`session.counts: ${field} must be a nonnegative integer`);
      }
      const { members, piecesDone, piecesTotal } = given;
      counts = { members, piecesDone, piecesTotal };
      if (!over) screen.show(view());
    },
  };
  driver = createDriver(session);
  for (const name of DRIVER) {
    if (typeof driver?.[name] !== 'function') throw new TypeError(`runTerminal: the driver has no ${name} function`);
  }

  input.setRawMode(true);
  write('\x1b[?2004h');
  screen.show(view());
  reporter.set(state.mode);
  input.on('data', chunk => {
    for (const event of reader.push(chunk)) dispatch(event);
  });
  /** The terminal closed or the process was asked to end (Spec §10.5). */
  const hangUp = () => {
    if (over) return;
    driver.stop();
    leaveWith();
  };
  // A closed terminal can take the input away before its signal is handled. An idle program has nothing
  // else to wait for, so Node would end it before it cleared up. Linux reports the closed terminal as EIO.
  input.on('end', hangUp);
  input.on('error', error => (error.code === 'EIO' ? hangUp() : leaveWith(error)));
  input.resume();
  return Object.assign(done, { hangUp });
}
