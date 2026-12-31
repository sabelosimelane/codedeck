import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import { getTaskDriver, getTaskDriverTurns, latestTaskDriver, replyToTaskDriver, stopTaskDriver } from '../../utils/taskDriversApi.js';
import StartTaskDriverDialog from './StartTaskDriverDialog.jsx';
import TaskDriverPanel from './TaskDriverPanel.jsx';

const POLL_MS = 2_000;

/** Drive this task from the landing bar: start Defect fix, or open the record. */
export default function TaskDriverControls({ task }) {
  const { showToast } = useToast();
  const [latest, setLatest] = useState(null);
  const [turns, setTurns] = useState(null);
  const [turnsError, setTurnsError] = useState(null);
  const [view, setView] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const alive = useRef(true);

  const readLatest = useCallback(async signal => {
    try {
      const driver = await latestTaskDriver(task.id, { signal });
      if (!alive.current) return null;
      setLatest(driver);
      setLoadError(null);
      return driver;
    } catch (error) {
      if (error.kind === 'cancelled' || signal?.aborted) return null;
      if (alive.current) setLoadError(error.message);
      return null;
    }
  }, [task.id]);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    readLatest(controller.signal);
    return () => { alive.current = false; controller.abort(); };
  }, [readLatest]);

  useEffect(() => {
    if (latest?.state !== 'driving') return undefined;
    const timer = setInterval(() => { readLatest(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [latest?.state, readLatest]);

  const openRecord = async driver => {
    setView('panel');
    try {
      const [fresh, history] = await Promise.all([getTaskDriver(driver.id), getTaskDriverTurns(driver.id)]);
      if (!alive.current) return;
      setLatest(fresh);
      setTurns(history);
      setTurnsError(null);
    } catch (error) {
      if (!alive.current) return;
      setTurns(null);
      setTurnsError(error.message);
      showToast({ type: 'error', message: error.message });
    }
  };

  const open = async () => {
    let driver;
    try {
      driver = await latestTaskDriver(task.id);
      if (!alive.current) return;
      setLatest(driver);
      setLoadError(null);
    } catch (error) {
      if (!alive.current) return;
      setLoadError(error.message);
      showToast({ type: 'error', message: error.message });
      return;
    }
    if (driver === null) {
      setView('start');
      return;
    }
    await openRecord(driver);
  };

  const stop = async () => {
    if (latest === null || stopping) return;
    setStopping(true);
    try {
      const stopped = await stopTaskDriver(latest.id);
      setLatest(stopped);
      showToast({ type: 'success', message: 'Driver off' });
    } catch (error) {
      showToast({ type: 'error', message: error.message });
    } finally {
      setStopping(false);
    }
  };

  const reply = async answer => {
    try {
      const next = await replyToTaskDriver(latest.id, answer);
      setLatest(next);
      showToast({ type: 'success', message: 'Reply sent' });
    } catch (error) {
      showToast({ type: 'error', message: error.message });
    }
  };

  const driving = latest?.state === 'driving';
  const label = driving ? (latest.activity === 'blocked' ? 'Driver needs you' : 'Driver on') : latest ? 'Driver record' : 'Drive this task';

  return (
    <>
      <Button size="small" onClick={open} data-driving={String(driving)} data-blocked={String(latest?.activity === 'blocked')}>{label}</Button>
      {loadError !== null && <span role="alert" className="pipeline-run-danger">{loadError}</span>}
      {view === 'start' && (
        <StartTaskDriverDialog task={task} previous={latest} onStarted={driver => { setLatest(driver); setView(null); openRecord(driver); }} onClose={() => setView(null)} />
      )}
      {view === 'panel' && latest !== null && (
        <TaskDriverPanel title={task.title} driver={latest} turns={turns} turnsError={turnsError} stopping={stopping}
          onStop={stop} onReply={reply} onDriveAgain={() => setView('start')} onClose={() => setView(null)} />
      )}
    </>
  );
}
