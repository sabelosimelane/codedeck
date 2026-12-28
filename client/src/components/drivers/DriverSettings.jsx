import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Button, Field, Note, TextInput } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import { getDriverSettings, saveDriverSettings } from '../../utils/terminalDriversApi.js';
import { DRIVER_LIMITS, integerError } from '../../../../shared/terminal-driver.mjs';
import AgentChoice from './AgentChoice.jsx';
import { choiceFault, readAgents } from './driverAgents.js';

const EMPTY = { agentId: '', effort: null, promptCap: '' };
const toForm = settings => ({ ...settings, promptCap: String(settings.promptCap) });
const readCap = text => (/^[0-9]+$/.test(text) ? Number(text) : null);

function faultMessage({ code, name }, effort) {
  if (code === 'missing') return 'The saved default agent no longer exists. Choose another one or none.';
  if (code === 'ineligible') return `${name} can no longer drive a terminal. Choose another one or none.`;
  return `${name} does not take the effort ${effort}. Choose the agent again.`;
}

/** Defaults of future terminal drivers. The settings footer saves and reverts them through `ref`. */
const DriverSettings = forwardRef(function DriverSettings({ onStateChange, active = false }, ref) {
  const { showToast } = useToast();
  const [saved, setSaved] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [agents, setAgents] = useState(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const busy = loading || submitting;
  const [loadError, setLoadError] = useState(null);
  const [errors, setErrors] = useState([]);
  const [attempt, setAttempt] = useState(0);
  const saving = useRef(false);
  const dirty = saved !== null && JSON.stringify(form) !== JSON.stringify(toForm(saved));
  const preserveForm = useRef(false);
  useEffect(() => { preserveForm.current = dirty; }, [dirty]);

  // Agents are edited in another tab of the same dialog, so they are read each time this one is shown.
  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    (async () => {
      try {
        const [settings, records] = await Promise.all([preserveForm.current || saving.current ? null : getDriverSettings({ signal }), readAgents({ signal })]);
        if (signal.aborted) return;
        if (settings !== null && !preserveForm.current) {
          setSaved(settings);
          setForm(toForm(settings));
        }
        setAgents(records);
        setLoadError(null);
      } catch (error) {
        if (signal.aborted) return;
        setLoadError(error.message);
        showToast({ type: 'error', message: error.message });
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [active, attempt, showToast]);

  const loaded = saved !== null && agents !== null;
  const fault = loaded ? choiceFault(agents, form) : null;
  const capError = saved === null ? null : integerError(readCap(form.promptCap), DRIVER_LIMITS.promptCapMin, DRIVER_LIMITS.promptCapMax);
  const valid = loaded && fault === null && capError === null;
  useEffect(() => { onStateChange?.({ dirty, busy, valid }); }, [dirty, busy, valid, onStateChange]);

  const edit = next => { setForm(current => ({ ...current, ...next })); setErrors([]); };
  const save = async () => {
    if (saving.current) return false;
    saving.current = true;
    setSubmitting(true);
    setErrors([]);
    try {
      const confirmed = await saveDriverSettings({ ...form, promptCap: readCap(form.promptCap) });
      setSaved(confirmed);
      setForm(toForm(confirmed));
      showToast({ type: 'success', message: 'Driver settings saved' });
      return true;
    } catch (error) {
      setErrors(error.errors ?? []);
      showToast({ type: 'error', message: error.message });
      return false;
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };
  useImperativeHandle(ref, () => ({
    save: async () => (dirty ? !busy && valid && save() : true),
    revert: () => { if (saved !== null) setForm(toForm(saved)); setErrors([]); },
  }));

  const errorOf = field => errors.find(error => error.field === field)?.message ?? null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {loadError !== null && (
        <Note tone="danger" role="alert">
          <span>Driver settings could not be loaded: {loadError}</span>
          <span><Button size="small" onClick={() => setAttempt(count => count + 1)} disabled={busy}>Try again</Button></span>
        </Note>
      )}
      <AgentChoice agents={agents ?? []} value={form} unavailable={fault !== null} onChange={edit} disabled={!loaded || busy}
        names={{ agent: 'Default driver agent', effort: 'Default driver effort' }} emptyLabel="No default agent"
        agentError={fault === null ? errorOf('agentId') : faultMessage(fault, form.effort)} effortError={errorOf('effort')} />
      <Field label="Prompt limit" hint="A driver stops after this many prompts." error={capError ?? errorOf('promptCap')}>
        <TextInput label="Prompt limit" type="number" min={DRIVER_LIMITS.promptCapMin} max={DRIVER_LIMITS.promptCapMax} step="1" value={form.promptCap}
          onChange={promptCap => edit({ promptCap })} invalid={capError !== null} disabled={!loaded || busy} />
      </Field>
      <span className="ui-field-hint">For drivers you start from now on. One that is on keeps the limit it was started with.</span>
    </div>
  );
});
export default DriverSettings;
