import React, { useEffect, useState } from 'react';
import { Button, Field, TextInput } from '../ui/index.jsx';
import { AGENT_PLUGINS_OFF_MAX, agentPluginsOffErrors } from '../../../../shared/pipeline-definitions.mjs';
import { updatePipelineSettings } from '../../utils/pipelinesApi';
import { parseSettings } from '../../utils/pipelineRecords';
import { useToast } from '../ToastContext';
import { failureMessage } from './definitionForm';

/** What the backend said about the list itself, when it refused it for that; else the failure's own message. */
function refusalMessage(failure) {
  const issue = Array.isArray(failure?.errors) ? failure.errors.find(error => String(error.field).startsWith('agentPluginsOff')) : null;
  return issue ? issue.message : failureMessage(failure);
}

/**
 * Settings → Workflows → Defaults: the Claude Code plugins that the agents a run starts are
 * launched without. The list is the backend's; each change is saved by itself and what is shown
 * is what the backend answered.
 *
 * @param {{ settings: object, onSaved: (settings: object) => void, onRefused: () => Promise<void>, onDirtyChange: (dirty: boolean) => void }} props
 */
export default function AgentPluginsOff({ settings, onSaved, onRefused, onDirtyChange }) {
  const { showToast } = useToast();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const saved = settings.agentPluginsOff;
  const typed = draft.trim();
  const [issue] = typed === '' ? [] : agentPluginsOffErrors([...saved, typed]);

  useEffect(() => { onDirtyChange(typed !== ''); }, [typed, onDirtyChange]);

  const save = async (agentPluginsOff, message, onDone) => {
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
      onDone();
      showToast({ type: 'success', message });
    } catch (failure) {
      showToast({ type: 'error', message: refusalMessage(failure) });
      // The list shows the backend's value, so read it (and its revision) again.
      await onRefused();
    } finally {
      setSaving(false);
    }
  };

  const add = (event) => {
    event.preventDefault();
    if (typed === '' || issue || saving) return;
    save([...saved, typed], `${typed} is off for run agents`, () => setDraft(''));
  };

  return (
    <section className="pipeline-section" aria-labelledby="pipeline-agent-plugins-off">
      <h3 id="pipeline-agent-plugins-off">Plugins off for run agents</h3>
      <p className="pipeline-hint">
        Claude Code plugins that the agents a run starts are launched without: their hooks, skills and MCP servers are not loaded
        in those sessions. Your own terminals keep every plugin, and agents of other CLIs are not affected. A change applies the
        next time a run starts an agent; an agent that is already running keeps what it started with. While the list has entries,
        a run stops at an agent whose saved command passes its own <code>--settings</code>.
      </p>
      {saved.length === 0
        ? <p className="pipeline-empty">No plugin is switched off: run agents start with all of yours.</p>
        : (
          <ul className="pipeline-list">
            {saved.map(plugin => (
              <li className="pipeline-item" key={plugin}>
                <span className="pipeline-item-text"><code>{plugin}</code></span>
                <span className="pipeline-item-actions">
                  <Button size="small" disabled={saving} aria-label={`Switch ${plugin} back on for run agents`}
                    onClick={() => save(saved.filter(other => other !== plugin), `${plugin} is back on for run agents`, () => {})}>
                    Switch back on
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      <form onSubmit={add}>
        <Field label="Plugin to switch off" hint="As Claude Code names it: name@marketplace." error={issue?.message}>
          <TextInput label="Plugin to switch off" value={draft} onChange={setDraft} maxLength={201}
            disabled={saving} invalid={Boolean(issue)} placeholder="name@marketplace" />
        </Field>
        <Button type="submit" disabled={typed === '' || Boolean(issue) || saving}
          aria-label="Switch off for run agents">{saving ? 'Saving…' : 'Switch off'}</Button>
      </form>
      {saved.length >= AGENT_PLUGINS_OFF_MAX && typed === '' && (
        <p className="pipeline-hint">The list is full at {AGENT_PLUGINS_OFF_MAX} plugins.</p>
      )}
    </section>
  );
}
