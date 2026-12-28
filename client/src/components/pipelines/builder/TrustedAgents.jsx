import React, { useEffect, useId, useRef, useState } from 'react';
import { getTrustedAgents, putTrustedAgents, TRUSTED_AGENT_LIMIT } from '../../../utils/adaptiveLearningApi';
import { parseAgent } from '../../../utils/pipelineRecords';
import { listAgents } from '../../../utils/pipelinesApi';

export default function TrustedAgents({ onSaved }) {
  const panelId = useId();
  const select = useRef(null);
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState(0);
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState([]);
  const [profiles, setProfiles] = useState(null);
  const [selection, setSelection] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (request === 0) return;
    const controller = new AbortController();

    async function load() {
      const [poolResult, profilesResult] = await Promise.allSettled([
        getTrustedAgents(controller.signal),
        listAgents({ signal: controller.signal }).then(records => records.map(parseAgent)),
      ]);
      if (controller.signal.aborted) return;
      if (poolResult.status === 'fulfilled') {
        setSaved(poolResult.value);
        setDraft(poolResult.value.agents);
        setConflicted(false);
      }
      if (profilesResult.status === 'fulfilled') setProfiles(profilesResult.value);
      const failures = [poolResult, profilesResult].filter(result => result.status === 'rejected');
      setLoadFailed(failures.length > 0);
      setError(failures.map(result => result.reason.message).join(' '));
      if (failures.length === 0 && request > 1) setMessage('Saved trusted agents reloaded.');
      setLoading(false);
    }

    load();
    return () => controller.abort();
  }, [request]);

  function reload() {
    setLoading(true);
    setError('');
    setMessage('');
    setSelection('');
    setRequest(value => value + 1);
  }

  function toggle() {
    setOpen(value => !value);
    if (request === 0) reload();
  }

  const pinned = new Set(draft.map(agent => agent.agentId));
  const available = profiles?.filter(profile => !pinned.has(profile.id));
  const candidate = available?.find(profile => profile.id === selection);
  const locked = loading || saving || conflicted || loadFailed || profiles === null;
  const changed = saved && (draft.length !== saved.agents.length || draft.some((pin, index) => {
    const old = saved.agents[index];
    return pin.agentId !== old.agentId || pin.agentRevision !== old.agentRevision;
  }));
  const saveDisabled = locked || !changed;

  function add() {
    setDraft(agents => [...agents, { agentId: candidate.id, agentRevision: candidate.revision }]);
    setSelection('');
    setMessage('');
  }

  function move(index, delta) {
    const destination = index + delta;
    if (destination < 0 || destination >= draft.length) return;
    setDraft(agents => {
      const next = [...agents];
      [next[destination], next[index]] = [next[index], next[destination]];
      return next;
    });
    setMessage('');
  }

  function updatePin(agentId, agentRevision) {
    setDraft(agents => agents.map(agent => agent.agentId === agentId ? { agentId, agentRevision } : agent));
    setMessage('');
  }

  function remove(agentId) {
    setDraft(agents => agents.filter(agent => agent.agentId !== agentId));
    setMessage('');
    select.current?.focus();
  }

  async function save(event) {
    event.preventDefault();
    if (saveDisabled) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const pool = await putTrustedAgents({ revision: saved.revision, agents: draft });
      setSaved(pool);
      setDraft(pool.agents);
      setMessage('Trusted agents saved.');
      onSaved?.();
    } catch (failure) {
      setError(failure.message);
      if (failure.status === 409) setConflicted(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="imp-learning">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={toggle}>Trusted agents</button>
      <form id={panelId} hidden={!open} onSubmit={save}>
        <p>Trusted profiles corroborate Adaptive Workflow proposals. The order breaks ties between eligible reviewers.</p>
        {loading && <p role="status">Loading trusted agents…</p>}
        {message && <p role="status">{message}</p>}
        {error && <p role="alert">{error}</p>}
        {loadFailed && saved && <p role="status">Showing the last loaded trusted agents until settings and saved profiles can be reloaded.</p>}
        {conflicted && <p>Reload saved trusted agents to replace your draft with the current settings before editing again.</p>}
        {saved && (
          <>
            <p>Pool revision {saved.revision}</p>
            {!draft.length && <p>No trusted profiles selected.</p>}
            {draft.length > 0 && (
              <ol aria-label="Trusted agent order" className="imp-trusted-order">
                {draft.map(({ agentId, agentRevision }, index) => {
                  const profile = profiles?.find(item => item.id === agentId);
                  const name = profile ? profile.name : agentId;
                  const stale = profile && profile.revision !== agentRevision;
                  return (
                    <li key={agentId}>
                      <strong>{name} · Revision {agentRevision}</strong>
                      {stale && <span>Stale · Saved profile is now at revision {profile.revision}</span>}
                      {profiles && !profile && <span>Unavailable · Saved profile was not found</span>}
                      <div className="imp-actions">
                        <button type="button" disabled={locked} aria-disabled={index === 0 || locked} aria-label={'Move ' + name + ' up'} onClick={() => move(index, -1)}>Move up</button>
                        <button type="button" disabled={locked} aria-disabled={index === draft.length - 1 || locked} aria-label={'Move ' + name + ' down'} onClick={() => move(index, 1)}>Move down</button>
                        {stale && (
                          <button type="button" disabled={locked} aria-label={'Refresh ' + name + ' revision'} onClick={() => updatePin(agentId, profile.revision)}>
                            Refresh revision
                          </button>
                        )}
                        <button type="button" disabled={locked} aria-label={'Remove ' + name} onClick={() => remove(agentId)}>Remove</button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="imp-actions">
              <label>
                Saved agent profile{' '}
                <select ref={select} value={selection} disabled={locked || draft.length >= TRUSTED_AGENT_LIMIT} onChange={event => setSelection(event.target.value)}>
                  <option value="">Choose a saved profile</option>
                  {available?.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · Revision {profile.revision}</option>)}
                </select>
              </label>
              <button type="button" disabled={locked || !candidate || draft.length >= TRUSTED_AGENT_LIMIT} onClick={add}>Add profile</button>
            </div>
            {draft.length === TRUSTED_AGENT_LIMIT && <p>The pool can contain up to {TRUSTED_AGENT_LIMIT} profiles.</p>}
          </>
        )}
        <div className="imp-actions">
          <button className="imp-primary" type="submit" disabled={saveDisabled}>{saving ? 'Saving…' : 'Save trusted agents'}</button>
          <button type="button" disabled={loading || saving || !request} onClick={reload}>Reload saved trusted agents</button>
        </div>
      </form>
    </section>
  );
}
