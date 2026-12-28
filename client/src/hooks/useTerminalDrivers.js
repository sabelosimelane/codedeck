import { useEffect, useRef, useState } from 'react';
import { driverAttention, readDriverQuestion } from '../../../shared/driver-attention.mjs';
import { DriverApiError, getDriver, getDriverRecord, latestDriver, listDriving, outcomeUnknown, replyToDriver, stopDriver } from '../utils/terminalDriversApi.js';

const CYCLE_MS = 2_000;
const TERMINAL_CHANGED = 'The terminal changed. Open Driver again';
const isCancelled = error => error instanceof DriverApiError && error.kind === 'cancelled';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A question has a sequence in history. Prompt counts alone cannot distinguish successive questions. */
export function decisionSeq({ driver, turns, turnsError }) {
  if (turnsError !== null || !driver.currentTerminal || driver.activity !== 'blocked' || !readDriverQuestion(driver.message)) return null;
  const last = turns?.at(-1);
  if (last?.action !== 'ask_owner' || last.message !== driver.message || last.seq !== driver.questionSeq) return null;
  return turns.filter(turn => turn.action === 'prompt').length === driver.promptsSent ? last.seq : null;
}

/**
 * Everything this page knows about terminal drivers, read from the backend and kept only in memory.
 * A blocked driver is one that is on: it stays in `active` and is announced once for each question.
 * A driver only ever goes from driving to stopped, so an ID in `ended` never comes back, however
 * late an older answer arrives.
 */
function createObserver({ publish, toast, controls }) {
  const active = new Map();
  // Non-blocked snapshots have no question sequence. Order overlapping reads by when
  // they began so an older response cannot undo a later observation of this driver.
  let observed = 0;
  const latestRead = new Map();
  const notices = new Map();
  const pending = new Map();
  const sending = new Set();
  const answered = new Map();
  const ended = new Set();
  const titles = new Map();
  // Switching off, by driver ID: the request under way, and an end seen before its answer.
  const stopping = new Map();
  const held = new Map();
  let sessionTitles = {};
  let shown = new Map();
  let stale = null;
  let record = null;
  // Which record is open or being opened, and the newest read of it. Older reads are ignored.
  let wanted = null;
  let reading = 0;
  let run = null;

  function rememberTitle(driver) {
    const title = driver.currentTerminal ? sessionTitles[driver.sessionId]?.title : null;
    if (title) titles.set(driver.id, title);
  }
  function update() {
    const next = new Map([...active.values()].filter(driver => driver.currentTerminal)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map(driver => [driver.sessionId, driver]));
    if (!same([...shown], [...next])) shown = next;
    publish({ activeBySession: shown, stale, record, stopping: new Set(stopping.keys()) });
  }

  const nameOf = driver => titles.get(driver.id) ?? driver.sessionId;
  /** Whether this is a question the page has not seen, of a driver it saw going on before. */
  const asksAnew = (driver, before) => driver.activity === 'blocked' && before !== undefined
    && !['activity', 'message', 'promptsSent', 'questionSeq'].every(field => before[field] === driver[field]);

  function dismissNotice(id) {
    pending.delete(id);
    if (!notices.has(id)) return;
    controls.current?.dismiss(notices.get(id));
    notices.delete(id);
  }

  async function reply(driver, seq, answer) {
    const { id } = driver;
    const signal = run;
    if (sending.has(id)) throw new Error('A reply is already being sent.');
    if (stale !== null) throw new Error('Wait for driver status to refresh before replying.');
    if (signal.aborted || stopping.has(id) || !same(active.get(id), driver) || driver.questionSeq !== seq || seq <= (answered.get(id) ?? 0)) {
      throw new Error('This question is no longer open. Check Driver for updates.');
    }
    sending.add(id);
    try {
      await replyToDriver(id, seq, answer, { signal });
    } catch (error) {
      if (outcomeUnknown(error)) throw new Error('Could not confirm delivery. Check driver status before trying again.');
      throw error;
    } finally {
      sending.delete(id);
    }
    if (signal.aborted) return;
    if (active.has(id)) answered.set(id, seq);
    if (same(active.get(id), driver)) {
      dismissNotice(id);
      // A repeated question with identical wording must still get its own notice.
      const resumed = { ...driver, activity: 'waiting_for_agent', message: null, questionSeq: null };
      latestRead.set(id, ++observed);
      active.set(id, resumed);
      if (same(record?.driver, driver)) {
        reading += 1;
        record = { ...record, driver: resumed };
      }
      update();
    }
    toast({ type: 'success', message: 'Reply sent to driver' });
  }

  function announcePause(driver, seq) {
    const kind = driverAttention(driver);
    const title = { decision: 'Driver needs you', delivery: 'Driver delivery issue', paused: 'Driver paused' }[kind];
    const notice = { type: kind === 'delivery' ? 'error' : 'warning', message: `${title}: ${nameOf(driver)}` };
    if (kind !== 'decision' || readDriverQuestion(driver.message)) {
      notice.detail = driver.message;
      if (controls.current) notice.action = {
        label: 'Open terminal',
        onClick() {
          const current = active.get(driver.id);
          if (run.aborted || stopping.has(driver.id) || !current?.currentTerminal
            || current.activity !== 'blocked' || asksAnew(current, driver)) return false;
          if (stale !== null) {
            toast({ type: 'error', message: 'Cannot open the terminal until driver status refreshes.' });
            return false;
          }
          return controls.current.open(driver.sessionId);
        },
      };
    }
    if (seq !== undefined) notice.reply = answer => reply(driver, seq, answer);
    const id = toast(notice);
    if (notice.detail && controls.current) notices.set(driver.id, id);
  }

  function announce(driver) {
    const name = nameOf(driver);
    if (driver.stopReason === 'end_state_reached') toast({ type: 'success', message: `Driver finished: ${name}` });
    else toast({ type: 'warning', message: `Driver stopped: ${name}` });
  }
  /** `own` is the confirmed answer to this page's own request, which alone may replace the usual toast. */
  function end(driver, { own = false } = {}) {
    const { id } = driver;
    if (ended.has(id)) return;
    dismissNotice(id);
    latestRead.delete(id);
    const wasActive = active.delete(id);
    if (stopping.has(id) && !own) {
      if (wasActive) held.set(id, driver);
      return;
    }
    const seen = held.delete(id) || wasActive;
    ended.add(id);
    answered.delete(id);
    if (own && driver.stopReason === 'owner') toast({ type: 'success', message: 'Driver off' });
    else if (seen || own) announce(driver);
    titles.delete(id);
  }
  // A slow read can arrive after a reply or a newer question, even with identical wording.
  const superseded = (driver, read) => driver.state === 'driving' && (
    read < (latestRead.get(driver.id) ?? 0)
    || (driver.currentTerminal && driver.questionSeq !== null
      && (driver.questionSeq <= (answered.get(driver.id) ?? 0)
        || driver.questionSeq < (active.get(driver.id)?.questionSeq ?? 0)))
  );

  function note(driver, read) {
    if (driver.state === 'stopped') {
      end(driver);
      return driver;
    }
    if (ended.has(driver.id) || held.has(driver.id)) return driver;
    const before = active.get(driver.id);
    if (superseded(driver, read)) return before;
    latestRead.set(driver.id, read);
    active.set(driver.id, driver);
    rememberTitle(driver);
    if (!driver.currentTerminal || driver.activity !== 'blocked' || asksAnew(driver, before)) dismissNotice(driver.id);
    if (driver.currentTerminal && asksAnew(driver, before) && !stopping.has(driver.id)) {
      if (readDriverQuestion(driver.message)) pending.set(driver.id, driver);
      else announcePause(driver);
    }
    return driver;
  }

  /** Reads the wanted record. Returns the driver and turns to show, or null when nobody waits for them any more. */
  async function readRecord(signal) {
    const id = wanted;
    reading += 1;
    const turn = reading;
    const read = ++observed;
    const found = await getDriverRecord(id, { signal });
    if (wanted !== id || reading !== turn) return null;
    const driver = note(found.driver, read);
    if (!driver.currentTerminal) {
      wanted = null;
      record = null;
      throw new Error(TERMINAL_CHANGED);
    }
    const turns = found.turns ?? (record?.driver.id === id ? record.turns : null);
    record = { driver, turns, turnsError: found.turnsError?.message ?? null };
    return record;
  }

  async function cycle(signal) {
    const problems = [];
    const attempt = async work => {
      try {
        await work();
      } catch (error) {
        if (signal.aborted) return;
        problems.push(error.message);
      }
    };
    await attempt(async () => {
      const known = [...active.keys()];
      const read = ++observed;
      const list = await listDriving({ signal });
      if (signal.aborted) return;
      list.forEach(driver => note(driver, read));
      // Missing from a complete list proves nothing: only its own record says that a driver stopped.
      const listed = new Set(list.map(driver => driver.id));
      for (const id of known) {
        if (listed.has(id) || !active.has(id)) continue;
        await attempt(async () => {
          const detailRead = ++observed;
          const driver = await getDriver(id, { signal });
          if (!signal.aborted) note(driver, detailRead);
        });
      }
    });
    if (wanted !== null && !signal.aborted) {
      await attempt(async () => {
        try {
          const found = await readRecord(signal);
          if (found?.turnsError) problems.push(found.turnsError);
        } catch (error) {
          if (error.message !== TERMINAL_CHANGED) throw error;
          toast({ type: 'warning', message: TERMINAL_CHANGED });
        }
      });
    }
    for (const [id, question] of [...pending]) {
      if (signal.aborted) return;
      await attempt(async () => {
        const read = ++observed;
        const found = await getDriverRecord(id, { signal });
        if (signal.aborted || pending.get(id) !== question || stopping.has(id)) return;
        if (superseded(found.driver, read)) return;
        if (!same(found.driver, question)) {
          pending.delete(id);
          note(found.driver, read);
          return;
        }
        if (found.turnsError) throw found.turnsError;
        pending.delete(id);
        const seq = decisionSeq(found);
        if (seq === null) return;
        announcePause(question, seq);
      });
    }
    if (signal.aborted) return;
    stale = problems[0] ?? null;
    update();
  }

  return {
    reply,
    start() {
      const controller = new AbortController();
      const { signal } = controller;
      let timer = null;
      const next = async () => {
        await cycle(signal);
        if (!signal.aborted) timer = setTimeout(next, CYCLE_MS);
      };
      run = signal;
      next();
      return () => {
        controller.abort();
        clearTimeout(timer);
        for (const id of notices.keys()) dismissNotice(id);
      };
    },
    setTitles(next) {
      sessionTitles = next;
      active.forEach(rememberTitle);
    },
    noteStarted(driver) { note(driver, ++observed); update(); },

    /** The record to open for a terminal, and the target a Start must name. Either may be null. */
    async lookup(sessionId, { signal: caller } = {}) {
      const signal = caller === undefined ? run : AbortSignal.any([run, caller]);
      const read = ++observed;
      const found = await latestDriver(sessionId, { signal });
      signal.throwIfAborted();
      const known = [...active.values()].find(driver => driver.sessionId === sessionId && driver.currentTerminal && driver.id !== found.driver?.id);
      let driver = found.driver === null ? null : note(found.driver, read);
      if (known !== undefined && driver?.state !== 'driving') {
        const detailRead = ++observed;
        const detail = await getDriver(known.id, { signal });
        signal.throwIfAborted();
        const current = note(detail, detailRead);
        if (current.state === 'driving' && current.currentTerminal) driver = current;
      }
      update();
      return { driver, target: found.target };
    },

    /** Resolves when the record is shown, or when another one was asked for meanwhile. */
    async openRecord(id) {
      wanted = id;
      if (record !== null && record.driver.id !== id) record = null;
      try {
        await readRecord(run);
      } catch (error) {
        if (wanted === id && record === null) wanted = null;
        if (!isCancelled(error)) throw error;
      } finally {
        update();
      }
    },
    closeRecord() { wanted = null; record = null; update(); },

    /** One request per driver at a time. Failures are told here; the poll finds out what really happened. */
    stop(id) {
      if (stopping.has(id)) return stopping.get(id);
      const signal = run;
      const request = (async () => {
        let stopped = null;
        try {
          stopped = await stopDriver(id);
        } catch (error) {
          if (!signal.aborted) toast({ type: 'error', message: error.message });
        }
        stopping.delete(id);
        if (signal.aborted) return;
        if (stopped !== null) end(stopped, { own: true });
        else if (held.has(id)) {
          const driver = held.get(id);
          active.set(id, driver);
          held.delete(id);
          end(driver);
        }
        if (stopped !== null && wanted === id && record !== null) {
          // Any read still under way began before the stop.
          reading += 1;
          record = { ...record, driver: stopped };
          update();
          try {
            await readRecord(signal);
          } catch (error) {
            if (signal.aborted) return;
            toast({ type: 'error', message: error.message });
          }
        }
        update();
      })();
      stopping.set(id, request);
      update();
      return request;
    },
  };
}

const NOTHING = Object.freeze({ activeBySession: new Map(), stale: null, record: null, stopping: new Set() });

/**
 * The page's one view of terminal drivers, mounted above the project switch. `activeBySession` maps
 * a live terminal to the driver that is on in it, `stale` says why the last read was incomplete, and
 * `record` is the open driver with its turns.
 */
export function useTerminalDrivers(showToast, sessionTitles = {}, noticeControls) {
  const [state, setState] = useState(NOTHING);
  const toastRef = useRef(showToast);
  toastRef.current = showToast;
  const controls = useRef(noticeControls);
  controls.current = noticeControls;
  const observerRef = useRef(null);
  observerRef.current ??= createObserver({ publish: setState, toast: message => toastRef.current(message), controls });
  const observer = observerRef.current;
  useEffect(() => { observer.setTitles(sessionTitles); }, [observer, sessionTitles]);
  useEffect(() => observer.start(), [observer]);
  const { lookup, openRecord, closeRecord, noteStarted, stop, reply } = observer;
  return { ...state, lookup, openRecord, closeRecord, noteStarted, stop, reply };
}
