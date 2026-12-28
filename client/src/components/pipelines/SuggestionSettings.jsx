import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { SUGGESTION_PROVIDERS } from '../../../../shared/prompt-suggestions.mjs';
import { TERMINAL_PROVIDER_LABELS, describeAdvisor } from '../../../../shared/prompt-advisor.mjs';
import { getAgentBackground, getSuggestionSettings, saveAgentBackground, saveSuggestionSettings } from '../../utils/promptSuggestionsApi';
import { Button, IconButton, Note } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import { OtherErrors, SelectField, TextField, errorsByField } from './definitionForm';
import './suggestion-settings.css';

const settingsPayload = ({ agentId, enabled }) => ({ agentId, enabled });
const toCommandForm = ({ mode, executable, args }) => ({ mode, executable: executable ?? '', args });
const commandPayload = ({ mode, executable, args }) => (mode === 'auto' ? { mode, executable: null, args: [] } : { mode, executable, args });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A stored record and the owner's draft of it. Reading again never replaces an unsaved draft or the
 * revision it was made from, so a change made elsewhere shows as a conflict when the draft is saved.
 * `read`, `write`, `toDraft` and `toPayload` must be stable; `write(payload, saved)` sends one save.
 */
function useDraft({ read, write, toDraft, toPayload, isConflict, savedMessage, allowLoad }) {
  const { showToast } = useToast();
  const [state, setState] = useState({ saved: null, draft: null });
  const [errors, setErrors] = useState({});
  const [problem, setProblem] = useState(null); // { message, action: 'retry' | 'load' | null }
  const [saving, setSaving] = useState(false);
  const turn = useRef(0); // Only the newest read may answer, and none that began before a save.
  const busy = useRef(false);
  const dirty = state.saved !== null && !same(toPayload(state.draft), toPayload(toDraft(state.saved)));
  const latest = useRef(null);
  latest.current = { dirty, draft: state.draft, allowLoad };

  const show = useCallback((record) => {
    setState({ saved: record, draft: toDraft(record) });
    setErrors({});
    setProblem(null);
  }, [toDraft]);

  const load = useCallback(async ({ replace = false, signal } = {}) => {
    turn.current += 1;
    const own = turn.current;
    const current = () => own === turn.current && !signal?.aborted;
    try {
      const record = await read({ signal });
      if (!current() || (!replace && latest.current.dirty)) return;
      const { draft, allowLoad } = latest.current;
      if (!allowLoad || allowLoad(draft, record, replace)) show(record);
    } catch (failure) {
      if (!current()) return;
      // A draft in conflict keeps its way out: the saved settings can be asked for again.
      // No toast: this screen also reads while its tab is hidden, and the message stays on it.
      setProblem({ message: failure.message, action: replace ? 'load' : 'retry' });
    }
  }, [read, show]);

  const save = async () => {
    if (busy.current) return;
    busy.current = true;
    turn.current += 1;
    setSaving(true);
    setErrors({});
    setProblem(null);
    try {
      const record = await write(toPayload(state.draft), state.saved);
      show(record);
      showToast({ type: 'success', message: savedMessage });
    } catch (failure) {
      setErrors(errorsByField(failure.errors ?? []));
      showToast({ type: 'error', message: failure.message });
      setProblem({ message: failure.message, action: null });
      // Without an answer from the server the save may have happened: only reading can tell.
      if (failure.kind !== 'refused' || (failure.status === 409 && await isConflict(state.saved))) {
        setProblem({ message: failure.message, action: 'load' });
      }
    } finally {
      turn.current += 1;
      busy.current = false;
      setSaving(false);
    }
  };

  /** `field` is the one edited; without it the errors no longer fit the draft and go. */
  const edit = (more, field) => {
    setState(current => ({ ...current, draft: { ...current.draft, ...more } }));
    setErrors(current => (field === undefined ? {} : Object.fromEntries(Object.entries(current).filter(([name]) => name !== field))));
  };
  return { ...state, dirty, errors, problem, saving, load, save, edit };
}

function Problem({ problem, loadLabel, onRetry, onLoad, disabled }) {
  if (problem === null) return null;
  return (
    <div className="pipeline-load-error suggestion-problem">
      <span role="alert">{problem.message}</span>
      {problem.action === 'retry' && <Button size="small" disabled={disabled} onClick={onRetry}>Retry</Button>}
      {problem.action === 'load' && <Button size="small" disabled={disabled} onClick={onLoad}>{loadLabel}</Button>}
    </div>
  );
}

// Every refusal of a background save for its revisions is a conflict: the record's or the agent's.
const commandConflict = async () => true;

/** How one saved agent is asked in the background. Mounted per agent, so nothing carries over to another. */
function BackgroundCommand({ agent, refresh, onStored, onDirtyChange, onReloadAgents }) {
  const { id, revision } = agent;
  const read = useCallback(options => getAgentBackground(id, options), [id]);
  const write = useCallback(
    (payload, saved) => saveAgentBackground({ agentId: id, agentRevision: revision, revision: saved.revision, ...payload }),
    [id, revision],
  );
  const { saved, draft, dirty, errors, problem, saving, load, save, edit } = useDraft({
    read, write, toDraft: toCommandForm, toPayload: commandPayload, isConflict: commandConflict, savedMessage: 'Background command saved',
  });
  useEffect(() => {
    const controller = new AbortController();
    load({ signal: controller.signal });
    return () => controller.abort();
  }, [load, refresh]);
  useEffect(() => { onStored(saved); }, [saved, onStored]);
  useEffect(() => { onDirtyChange(dirty); return () => onDirtyChange(false); }, [dirty, onDirtyChange]);

  const loadSaved = () => { onReloadAgents?.(); load({ replace: true }); };
  const problemNote = <Problem problem={problem} loadLabel="Load saved command" onRetry={() => load()} onLoad={loadSaved} disabled={saving} />;
  if (draft === null) {
    return (
      <div role="group" aria-label="Background command" className="pipeline-form">
        {problem === null ? <p role="status" className="pipeline-empty">Reading the background command…</p> : problemNote}
      </div>
    );
  }
  const stale = saved.mode === 'explicit' && saved.agentRevision !== revision;
  const setArg = index => value => edit({ args: draft.args.map((arg, i) => (i === index ? value : arg)) }, `args.${index}`);
  return (
    <div role="group" aria-label="Background command" className="pipeline-form">
      <h4>Background command</h4>
      <p className="pipeline-hint">Used only to ask for a suggestion. The command that starts this agent in a terminal stays as it is, and saving runs nothing.</p>
      <fieldset className="suggestion-fields" disabled={saving}>
        <SelectField label="Background command mode" caption="How to ask this agent" value={draft.mode} error={errors.mode} onChange={mode => edit({ mode })}>
          <option value="auto">Detect automatically</option>
          <option value="explicit">Use an explicit command</option>
        </SelectField>
        {draft.mode === 'explicit' && (
          <>
            <TextField label="Executable" caption="Executable (absolute path)" value={draft.executable} error={errors.executable} onChange={executable => edit({ executable }, 'executable')} />
            {draft.args.map((arg, index) => (
              // Its place is its identity: arguments are ordered and may repeat.
              <div className="suggestion-argument" key={index}>
                <TextField label={`Argument ${index + 1}`} caption={`Argument ${index + 1}`} value={arg} error={errors[`args.${index}`]} onChange={setArg(index)} />
                <IconButton tone="danger" aria-label={`Remove argument ${index + 1}`} onClick={() => edit({ args: draft.args.filter((_, i) => i !== index) })}><Trash2 size={13} /></IconButton>
              </div>
            ))}
            <p className="pipeline-hint">Each argument is passed exactly as typed, spaces included. Do not put passwords or keys here.</p>
            <Button size="small" onClick={() => edit({ args: [...draft.args, ''] })}><Plus size={12} /> Add argument</Button>
          </>
        )}
      </fieldset>
      <OtherErrors errors={errors} shownFields={['mode', ...(draft.mode === 'explicit' ? ['executable', ...draft.args.map((_, index) => `args.${index}`)] : [])]} />
      {problemNote}
      <div className="pipeline-form-actions suggestion-actions">
        <span className="pipeline-spacer" />
        <Button disabled={saving || !(dirty || stale)} onClick={save}>{saving ? 'Saving…' : 'Save background command'}</Button>
      </div>
    </div>
  );
}

function Destination({ name, advisor }) {
  return (
    <div role="group" aria-label="Suggestion destination" className="pipeline-item suggestion-destination">
      <div className="pipeline-item-text">
        <span className="pipeline-item-name">{name}</span>
        {advisor === null ? <span className="pipeline-item-meta">Checking how this agent can be asked…</span> : (
          <>
            {advisor.label !== null && <span className="pipeline-item-meta">Asks <code>{advisor.label}</code> · Model: {advisor.model}</span>}
            {advisor.setup !== null && <Note tone="warning" role="status">{advisor.setup.message}</Note>}
          </>
        )}
      </div>
    </div>
  );
}

function ProviderSwitch({ provider, checked, error, onChange }) {
  const errorId = useId();
  return (
    <div>
      <label className="pipeline-check">
        <input type="checkbox" aria-label={`Suggest in ${TERMINAL_PROVIDER_LABELS[provider]} terminals`} checked={checked}
          aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} onChange={event => onChange(event.target.checked)} />
        <span>{TERMINAL_PROVIDER_LABELS[provider]}</span>
      </label>
      {error && <span id={errorId} className="pipeline-field-error">{error}</span>}
    </div>
  );
}

const writeSettings = (payload, saved) => saveSuggestionSettings({ revision: saved.revision, ...payload });

/** The server refuses both a stale revision and an advisor that is not set up with 409: reading tells them apart. */
async function settingsConflict(saved) {
  try {
    return (await getSuggestionSettings()).revision !== saved.revision;
  } catch (failure) {
    // Not known, so the owner gets the choice; the refusal itself is on screen already.
    console.warn(`Suggestion settings could not be compared after a refused save: ${failure.message}`);
    return true;
  }
}

/** Settings → Agents: the shared advisor, the eight terminal switches and how the advisor is asked. */
export default function SuggestionSettings({ agents, active = false, onDirtyChange, onReloadAgents }) {
  const [commandDirty, setCommandDirty] = useState(false);
  const deferredRefresh = useRef(false);
  const confirmDiscard = () => window.confirm('Discard the unsaved background command of this agent?');
  const { saved, draft, dirty, errors, problem, saving, load, save, edit } = useDraft({
    read: getSuggestionSettings, write: writeSettings, toDraft: settingsPayload, toPayload: settingsPayload,
    isConflict: settingsConflict, savedMessage: 'Suggestion settings saved',
    // Changing the advisor unmounts its command editor. Check at response time because
    // the owner may have started editing while a settings read was in flight.
    allowLoad(current, incoming, replace) {
      if (!commandDirty || current.agentId === incoming.agentId) return true;
      if (replace) return confirmDiscard();
      deferredRefresh.current = true;
      return false;
    },
  });
  const [stored, setStored] = useState(null); // The selected agent's saved background command.
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!commandDirty && deferredRefresh.current) {
      deferredRefresh.current = false;
      load();
    }
  }, [commandDirty, load]);
  useEffect(() => {
    const controller = new AbortController();
    load({ signal: controller.signal });
    setRefresh(count => count + 1);
    return () => controller.abort();
  }, [load, agents, active]);
  useEffect(() => { onDirtyChange?.(dirty || commandDirty); }, [dirty, commandDirty, onDirtyChange]);

  const problemNote = <Problem problem={problem} loadLabel="Load saved settings" onRetry={() => load()} onLoad={() => { onReloadAgents?.(); load({ replace: true }); }} disabled={saving} />;
  if (draft === null) {
    return (
      <section className="pipeline-section" aria-label="Next prompt suggestions">
        <h3>Next prompt suggestions</h3>
        {problem === null ? <p role="status" className="pipeline-empty">Reading the suggestion settings…</p> : problemNote}
      </section>
    );
  }

  const { agentId, enabled } = draft;
  const agent = agents.find(one => one.id === agentId) ?? null;
  const background = agent !== null && stored?.agentId === agent.id ? stored : null;
  const choose = (value) => {
    if (commandDirty && !confirmDiscard()) return;
    edit({ agentId: value === '' ? null : value }, 'agentId');
  };
  return (
    <section className="pipeline-section" aria-label="Next prompt suggestions">
      <h3>Next prompt suggestions</h3>
      <p className="pipeline-hint">When an agent finishes in a terminal, one saved agent suggests what you could ask next. You decide whether to use it: nothing is sent for you.</p>
      <Note>For every terminal switched on below, only conversation text may be sent to the chosen agent's provider. CodeDeck does not include project instruction files.</Note>
      <fieldset className="suggestion-fields" disabled={saving}>
        <SelectField label="Suggestion advisor" caption="Advisor for all terminals" value={agentId ?? ''} error={errors.agentId} onChange={choose}>
          <option value="">No advisor (suggestions off)</option>
          {agents.map(one => <option key={one.id} value={one.id}>{one.name}</option>)}
          {agentId !== null && agent === null && <option value={agentId}>Unavailable agent</option>}
        </SelectField>
        {agentId !== null && <Destination name={agent?.name ?? 'Unavailable agent'} advisor={agent !== null && background === null ? null : describeAdvisor({ agent, background })} />}
        <div role="group" aria-label="Terminals with suggestions" className="suggestion-switches">
          {SUGGESTION_PROVIDERS.map(provider => (
            <ProviderSwitch key={provider} provider={provider} checked={enabled[provider]} error={errors[`enabled.${provider}`]}
              onChange={value => edit({ enabled: { ...enabled, [provider]: value } }, `enabled.${provider}`)} />
          ))}
        </div>
      </fieldset>
      <OtherErrors errors={errors} shownFields={['agentId', ...SUGGESTION_PROVIDERS.map(provider => `enabled.${provider}`)]} />
      {problemNote}
      <div className="pipeline-form-actions suggestion-actions">
        <span className="pipeline-spacer" />
        <Button variant="primary" disabled={saving || !dirty} onClick={save}>{saving ? 'Saving…' : 'Save suggestion settings'}</Button>
      </div>
      {agent !== null && (
        <BackgroundCommand key={agent.id} agent={agent} refresh={refresh} onStored={setStored} onDirtyChange={setCommandDirty} onReloadAgents={onReloadAgents} />
      )}
    </section>
  );
}
