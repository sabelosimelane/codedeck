import { useEffect, useRef, useState } from 'react';
import { DriverApiError, getDriver, getDriverRecord, latestDriver, listDriving, stopDriver } from '../utils/terminalDriversApi.js';

const CYCLE_MS = 2_000;
const TERMINAL_CHANGED = 'The terminal changed. Open Driver again';
const isCancelled = error => error instanceof DriverApiError && error.kind === 'cancelled';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Everything this page knows about terminal drivers, read from the backend and kept only in memory.
 * A blocked driver is one that is on: it stays in `active` and is announced once for each question.
 * A driver only ever goes from driving to stopped, so an ID in `ended` never comes back, however
 * late an older answer arrives.
 */
function createObserver({ publish, toast }) {
  const active = new Map();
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
    && !['activity', 'message', 'promptsSent'].every(field => before[field] === driver[field]);

  function announce(driver) {
    const name = nameOf(driver);
    if (driver.stopReason === 'end_state_reached') toast({ type: 'success', message: `Driver finished: ${name}` });
    else toast({ type: 'warning', message: `Driver stopped: ${name}` });
  }
  /** `own` is the confirmed answer to this page's own request, which alone may replace the usual toast. */
  function end(driver, { own = false } = {}) {
    const { id } = driver;
    if (ended.has(id)) return;
    const wasActive = active.delete(id);
    if (stopping.has(id) && !own) {
      if (wasActive) held.set(id, driver);
      return;
    }
    const seen = held.delete(id) || wasActive;
    ended.add(id);
    if (own && driver.stopReason === 'owner') toast({ type: 'success', message: 'Driver off' });
    else if (seen || own) announce(driver);
    titles.delete(id);
  }
  function note(driver) {
    if (driver.state === 'stopped') return end(driver);
    if (ended.has(driver.id) || held.has(driver.id)) return undefined;
    const before = active.get(driver.id);
    active.set(driver.id, driver);
    rememberTitle(driver);
    if (asksAnew(driver, before) && !stopping.has(driver.id)) toast({ type: 'warning', message: `Driver needs you: ${nameOf(driver)}` });
    return undefined;
  }

  /** Reads the wanted record. Returns the driver and turns to show, or null when nobody waits for them any more. */
  async function readRecord(signal) {
    const id = wanted;
    reading += 1;
    const turn = reading;
    const found = await getDriverRecord(id, { signal });
    if (wanted !== id || reading !== turn) return null;
    note(found.driver);
    if (!found.driver.currentTerminal) {
      wanted = null;
      record = null;
      throw new Error(TERMINAL_CHANGED);
    }
    const turns = found.turns ?? (record?.driver.id === id ? record.turns : null);
    record = { driver: found.driver, turns, turnsError: found.turnsError?.message ?? null };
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
      const list = await listDriving({ signal });
      if (signal.aborted) return;
      list.forEach(note);
      // Missing from a complete list proves nothing: only its own record says that a driver stopped.
      const listed = new Set(list.map(driver => driver.id));
      for (const id of known) {
        if (listed.has(id) || !active.has(id)) continue;
        await attempt(async () => {
          const driver = await getDriver(id, { signal });
          if (!signal.aborted) note(driver);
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
    if (signal.aborted) return;
    stale = problems[0] ?? null;
    update();
  }

  return {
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
      return () => { controller.abort(); clearTimeout(timer); };
    },
    setTitles(next) {
      sessionTitles = next;
      active.forEach(rememberTitle);
    },
    noteStarted(driver) { note(driver); update(); },

    /** The record to open for a terminal, and the target a Start must name. Either may be null. */
    async lookup(sessionId) {
      const signal = run;
      const found = await latestDriver(sessionId, { signal });
      const known = [...active.values()].find(driver => driver.sessionId === sessionId && driver.currentTerminal && driver.id !== found.driver?.id);
      let { driver } = found;
      if (known !== undefined && driver?.state !== 'driving') {
        const current = await getDriver(known.id, { signal });
        note(current);
        if (current.state === 'driving' && current.currentTerminal) driver = current;
      }
      if (driver !== null) note(driver);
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
export function useTerminalDrivers(showToast, sessionTitles = {}) {
  const [state, setState] = useState(NOTHING);
  const toastRef = useRef(showToast);
  toastRef.current = showToast;
  const observerRef = useRef(null);
  observerRef.current ??= createObserver({ publish: setState, toast: message => toastRef.current(message) });
  const observer = observerRef.current;
  useEffect(() => { observer.setTitles(sessionTitles); }, [observer, sessionTitles]);
  useEffect(() => observer.start(), [observer]);
  const { lookup, openRecord, closeRecord, noteStarted, stop } = observer;
  return { ...state, lookup, openRecord, closeRecord, noteStarted, stop };
}
