import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import {
  askTaskDriver, getTaskDriver, getTaskDriverChat, getTaskDriverTurns, latestTaskDriver, replyToTaskDriver, stopTaskDriver,
} from '../../utils/taskDriversApi.js';
import DriverPanel from './DriverPanel.jsx';
import StartTaskDriverDialog from './StartTaskDriverDialog.jsx';

const POLL_MS = 2_000;
const TASK_CHAT = {
  get: getTaskDriverChat,
  ask: askTaskDriver,
  canAsk: () => true,
  looking: agentName => `${agentName} is looking at the run…`,
  empty: 'Ask what the driver makes of this run, including the workers it opened.',
  gone: 'Nothing was asked about this run.',
  disclosure: 'The driver’s AI provider gets your question with the bug, the turns and the worker terminals. It changes nothing in those terminals or in what the driver does.',
  unavailable: 'This run can no longer be asked about.',
};

const panelDriver = driver => ({
  ...driver,
  agentName: driver.driverAgentName,
  effort: driver.driverEffort,
  currentTerminal: true,
});

/** Drive this task from the landing bar: start Defect fix, or open the same driver dialog. */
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

  const readRecord = useCallback(async (driver, signal) => {
    try {
      const [fresh, history] = await Promise.all([getTaskDriver(driver.id, { signal }), getTaskDriverTurns(driver.id, { signal })]);
      if (!alive.current) return;
      setLatest(fresh);
      setTurns(history);
      setTurnsError(null);
    } catch (error) {
      if (error.kind === 'cancelled' || signal?.aborted || !alive.current) return;
      setTurnsError(error.message);
      showToast({ type: 'error', message: error.message });
    }
  }, [showToast]);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    readLatest(controller.signal);
    return () => { alive.current = false; controller.abort(); };
  }, [readLatest]);

  useEffect(() => {
    if (latest?.state !== 'driving' && view !== 'panel') return undefined;
    const timer = setInterval(() => {
      if (view === 'panel' && latest !== null) readRecord(latest);
      else readLatest();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [latest, view, readLatest, readRecord]);

  const openRecord = async driver => {
    setView('panel');
    await readRecord(driver);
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

  const reply = async (_driver, _seq, answer) => {
    const next = await replyToTaskDriver(latest.id, answer);
    setLatest(next);
    showToast({ type: 'success', message: 'Reply sent' });
    await readRecord(next);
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
        <DriverPanel title={task.title} record={{ driver: panelDriver(latest), turns, turnsError }} stale={null} stopping={stopping} busy={false}
          run={{ workers: latest.workers, reviewAccepted: latest.reviewAccepted }} chat={TASK_CHAT}
          onReply={reply} onStop={stop} onDriveAgain={() => setView('start')} onClose={() => setView(null)} />
      )}
    </>
  );
}
