import React, { useEffect, useRef, useState } from 'react';
import DriverPanel from './DriverPanel.jsx';
import StartDriverDialog from './StartDriverDialog.jsx';

const NOT_RUNNING = 'This terminal is not running. Open it again before you drive it.';
const REMOTE = 'Remote terminals cannot be driven';

/** What the terminals of a page without a driver hook get. */
export const NO_DRIVERS = Object.freeze({
  activeBySession: new Map(), stale: null, record: null, stopping: new Set(),
  lookup: async () => { throw new Error('Terminal drivers are not available here'); },
  openRecord: async () => {}, closeRecord() {}, noteStarted() {}, stop: async () => {},
});

/**
 * The one driver dialog of a terminal area. A click reads what the terminal has now and then opens
 * the Start dialog or the record; whatever arrives after the owner moved on opens nothing.
 */
export function useDriverControls({ drivers, projectName, titleOf, focusTerminal, showToast }) {
  const [view, setView] = useState(null);
  const [looking, setLooking] = useState(null);
  const turnRef = useRef(0);
  const focusRef = useRef(null);
  const { record, closeRecord, openRecord, lookup } = drivers;

  const leave = () => { turnRef.current += 1; setView(null); setLooking(null); closeRecord(); };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => () => leaveRef.current(), [projectName]);

  // The dialog has to be gone first: while it is there it keeps the focus.
  useEffect(() => {
    if (view !== null || focusRef.current === null) return;
    const sessionId = focusRef.current;
    focusRef.current = null;
    focusTerminal(sessionId);
  });
  const close = () => { focusRef.current = view?.sessionId ?? null; leave(); };

  // The record closes by itself when its terminal is gone.
  const recordGone = view?.kind === 'panel' && record === null;
  useEffect(() => {
    if (recordGone) leaveRef.current();
  }, [recordGone]);

  /** The buttons are off while `looking` is set. `work` gets a function that says whether the owner is still waiting for it. */
  async function look(sessionId, work) {
    turnRef.current += 1;
    const turn = turnRef.current;
    setLooking(sessionId);
    await work(() => turnRef.current === turn);
    if (turnRef.current === turn) setLooking(null);
  }
  const showStart = (sessionId, fields) => setView({ kind: 'start', sessionId, target: null, refusal: null, latestId: null, previous: null, ...fields });

  const open = (sessionId, { remote }) => look(sessionId, async waiting => {
    let found;
    try {
      found = await lookup(sessionId);
    } catch (error) {
      if (waiting()) showStart(sessionId, { refusal: error.message });
      return;
    }
    if (!waiting()) return;
    const { driver, target } = found;
    if (driver === null) {
      showStart(sessionId, { target, refusal: target !== null ? null : remote ? REMOTE : NOT_RUNNING });
      return;
    }
    try {
      await openRecord(driver.id);
      if (waiting()) setView({ kind: 'panel', sessionId });
    } catch (error) {
      if (waiting()) showToast({ type: 'error', message: error.message });
    }
  });

  const driveAgain = () => look(view.sessionId, async waiting => {
    const { sessionId } = view;
    try {
      const { driver, target } = await lookup(sessionId);
      if (!waiting()) return;
      if (driver?.id !== record.driver.id) {
        showToast({ type: 'error', message: 'This record is no longer the latest. Open Driver again' });
        close();
        return;
      }
      showStart(sessionId, { target, refusal: target === null ? NOT_RUNNING : null, latestId: driver.id, previous: driver });
      closeRecord();
    } catch (error) {
      if (waiting()) showToast({ type: 'error', message: error.message });
    }
  });

  const started = driver => {
    drivers.noteStarted(driver);
    showToast({ type: 'success', message: 'Driver on' });
    close();
  };
  const found = driver => look(driver.sessionId, async waiting => {
    try {
      await openRecord(driver.id);
      if (waiting()) setView({ kind: 'panel', sessionId: driver.sessionId });
    } catch (error) {
      if (!waiting()) return;
      showToast({ type: 'error', message: error.message });
      close();
    }
  });

  let dialog = null;
  if (view?.kind === 'start') {
    dialog = (
      <StartDriverDialog key={`${view.sessionId}:${view.latestId}`} sessionId={view.sessionId} title={titleOf(view.sessionId)} target={view.target} refusal={view.refusal}
        latestId={view.latestId} previous={view.previous} lookup={lookup} onStarted={started} onFound={found} onClose={close} />
    );
  } else if (view?.kind === 'panel' && record !== null) {
    dialog = (
      <DriverPanel title={titleOf(view.sessionId)} record={record} stale={drivers.stale} stopping={drivers.stopping.has(record.driver.id)} busy={looking !== null}
        onReply={drivers.reply} onStop={() => drivers.stop(record.driver.id)} onDriveAgain={driveAgain} onClose={close} />
    );
  }
  return { open, looking, isOpen: view !== null, dialog };
}
