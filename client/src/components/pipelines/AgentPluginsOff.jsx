import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui/index.jsx';
import { AGENT_PLUGINS_OFF_MAX } from '../../../../shared/pipeline-definitions.mjs';
import { listAgentPlugins, updatePipelineSettings } from '../../utils/pipelinesApi';
import { parseSettings } from '../../utils/pipelineRecords';
import { useToast } from '../ToastContext';
import { failureMessage } from './definitionForm';

/** What the backend said about the list itself, when it refused it for that; else the failure's own message. */
function refusalMessage(failure) {
  const issue = Array.isArray(failure?.errors) ? failure.errors.find(error => String(error.field).startsWith('agentPluginsOff')) : null;
  return issue ? issue.message : failureMessage(failure);
}

/**
 * One row per plugin: those installed in Claude Code, the ones the owner has on first, then
 * any that is switched off without being installed here (uninstalled since, or installed only
 * on the remote host a run uses), which is still applied at every launch.
 * `installed` is null when the installed plugins could not be read.
 */
function pluginRows(installed, off) {
  const row = (id, plugin) => {
    const isOff = off.includes(id);
    const notes = [];
    if (isOff) notes.push('Off for run agents');
    else if (plugin?.enabled !== false) notes.push('On for run agents');
    if (plugin?.enabled === false) notes.push('Already off in your Claude Code settings');
    if (plugin?.enabled === null) notes.push('Not set in your Claude Code settings');
    if (plugin && !plugin.switchable) notes.push('Its name cannot be passed to a run agent, so it cannot be switched off here');
    if (plugin === null) notes.push('Not installed in Claude Code on this machine');
    return { id, isOff, notes, switchable: plugin === undefined || plugin === null || plugin.switchable };
  };
  // Not read: only what is switched off is known, and nothing is said about where it is installed.
  if (installed === null) return off.map(id => row(id, undefined));
  const known = new Set(installed.map(plugin => plugin.id));
  return [
    ...installed.filter(plugin => plugin.enabled !== false).map(plugin => row(plugin.id, plugin)),
    ...installed.filter(plugin => plugin.enabled === false).map(plugin => row(plugin.id, plugin)),
    ...off.filter(id => !known.has(id)).map(id => row(id, null)),
  ];
}

/**
 * Settings → Workflows → Defaults: the Claude Code plugins installed on this machine, each with a
 * switch that leaves it out of the agents a run starts. Which are switched off is the backend's
 * list; each change is saved by itself and what is shown is what the backend answered.
 *
 * @param {{ settings: object, onSaved: (settings: object) => void, onRefused: () => Promise<void>, active?: boolean }} props
 */
export default function AgentPluginsOff({ settings, onSaved, onRefused, active = false }) {
  const { showToast } = useToast();
  // null while the installed plugins are being read or could not be.
  const [installed, setInstalled] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);
  const off = settings.agentPluginsOff;

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setInstalled(await listAgentPlugins());
    } catch (failure) {
      const message = failureMessage(failure);
      setInstalled(null);
      setLoadError(message);
      showToast({ type: 'error', message });
    }
  }, [showToast]);

  useEffect(() => { load(); }, [load]);
  // Plugins are installed and removed outside CodeDeck: read them again each time Settings opens.
  useEffect(() => { if (active) load(); }, [active, load]);

  const save = async (agentPluginsOff, message) => {
    setSaving(true);
    try {
      const next = parseSettings(await updatePipelineSettings({
        setupAgentId: settings.setupAgentId,
        setupEffort: settings.setupEffort,
        defaultBaseBranch: settings.defaultBaseBranch,
        timeouts: settings.timeouts,
        revision: settings.revision,
        agentPluginsOff,
      }));
      onSaved(next);
      showToast({ type: 'success', message });
    } catch (failure) {
      showToast({ type: 'error', message: refusalMessage(failure) });
      // The rows show the backend's value, so read it (and its revision) again.
      await onRefused();
    } finally {
      setSaving(false);
    }
  };

  const loading = installed === null && loadError === null;
  const rows = loading ? [] : pluginRows(installed, off);
  const full = off.length >= AGENT_PLUGINS_OFF_MAX;

  return (
    <section className="pipeline-section" aria-labelledby="pipeline-agent-plugins-off">
      <h3 id="pipeline-agent-plugins-off">Plugins off for run agents</h3>
      <p className="pipeline-hint">
        The Claude Code plugins installed on this machine. Switch one off and the agents a run starts are launched without it: its
        hooks, skills and MCP servers are not loaded in those sessions. Your own terminals keep every plugin, and agents of other
        CLIs are not affected. A change applies the next time a run starts an agent; an agent that is already running keeps what it
        started with. While a plugin is off here, a run stops at an agent whose saved command passes its own <code>--settings</code>.
      </p>
      {loading && <p className="pipeline-empty" role="status">Reading the plugins installed in Claude Code…</p>}
      {loadError && (
        <div className="pipeline-load-error">
          <span role="alert">{loadError}</span>
          <Button onClick={load} aria-label="Read the installed plugins again">Retry</Button>
        </div>
      )}
      {!loading && !loadError && rows.length === 0 && (
        <p className="pipeline-empty">Claude Code has no plugins installed on this machine.</p>
      )}
      {rows.length > 0 && (
        <ul className="pipeline-list">
          {rows.map(({ id, isOff, notes, switchable }) => (
            <li className="pipeline-item" key={id}>
              <span className="pipeline-item-text">
                <code>{id}</code>
                {notes.map(note => <span className="pipeline-item-meta" key={note}>{note}</span>)}
              </span>
              {(isOff || switchable) && (
                <span className="pipeline-item-actions">
                  {isOff
                    ? (
                      <Button size="small" disabled={saving} aria-label={`Switch ${id} back on for run agents`}
                        onClick={() => save(off.filter(other => other !== id), `${id} is back on for run agents`)}>
                        Switch back on
                      </Button>
                    )
                    : (
                      <Button size="small" disabled={saving || full} aria-label={`Switch ${id} off for run agents`}
                        onClick={() => save([...off, id], `${id} is off for run agents`)}>
                        Switch off
                      </Button>
                    )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {full && <p className="pipeline-hint">The list is full at {AGENT_PLUGINS_OFF_MAX} plugins: switch one back on to switch off another.</p>}
    </section>
  );
}
