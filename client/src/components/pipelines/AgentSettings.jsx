import React, { useCallback, useEffect, useState } from 'react';
import AgentList from './AgentList';
import CrewSettings from './CrewSettings';
import { listAgents } from '../../utils/pipelinesApi';
import { parseAgent } from '../../utils/pipelineRecords';
import { useToast } from '../ToastContext';
import { failureMessage } from './definitionForm';
import './pipeline-settings.css';

export { readDevelopmentAssignment } from './CrewSettings';

export default function AgentSettings({ onDirtyChange, active = false }) {
  const { showToast } = useToast();
  const [agents, setAgents] = useState(null);
  const [error, setError] = useState(null);
  const [listDirty, setListDirty] = useState(false);
  const [crewDirty, setCrewDirty] = useState(false);
  useEffect(() => { onDirtyChange?.(listDirty || crewDirty); }, [listDirty, crewDirty, onDirtyChange]);
  const load = useCallback(async () => {
    try { setAgents((await listAgents()).map(parseAgent)); setError(null); }
    catch (failure) { const message = failureMessage(failure); setError(message); showToast({ type: 'error', message }); }
  }, [showToast]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (active) load(); }, [active, load]);
  if (error) return <section className="pipeline-settings"><p role="alert">{error}</p><button type="button" onClick={load}>Retry</button></section>;
  if (agents === null) return <p role="status">Loading agents…</p>;
  return <div className="pipeline-settings">
    <AgentList active={active} agents={agents} onChanged={load} onDirtyChange={setListDirty} />
    <CrewSettings active={active} agents={agents} onDirtyChange={setCrewDirty} />
  </div>;
}
