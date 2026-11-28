import React, { useCallback, useEffect, useState } from 'react';
import { Button, Dialog, Field, Select, TextArea, TextInput } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import Terminal from '../Terminal';
import NoteContent from '../tasks/NoteContent';
import EvalBatches from './EvalBatches';
import {
  EvalApiError,
  createEvalCase,
  deleteEvalCase,
  listEvalCases,
  listEvalRuns,
  setEvalCaseState,
  updateEvalCase,
  validateEvalCase,
} from '../../utils/evalsApi';
import { getRun as getPipelineRun, listRunNotes } from '../../utils/pipelinesApi';

const KINDS = ['developer', 'reviewer', 'tester'];
const SIGNALS = ['', 'COMPLETE', 'CONTINUE'];

const emptyForm = () => ({
  name: '', role: '', kind: 'developer', project: '', repository: '', sourceCommit: '',
  seed: 'null', seedCommitted: false, solution: 'null', hiddenCommit: '', hiddenPaths: '',
  prompt: '', readOnly: false, progressFile: '', notes: '[]', setup: false,
  checks: '[]', checkPatches: '{}', ticks: '[]', signal: '', referenceSec: '60', timeLimitSec: '120',
});

/** A stored case back into the create form. Patch and note texts are files, not
 * stored fields, so they come back empty: re-paste them to keep them. */
function formOf(evaluation) {
  const manifest = evaluation.manifest;
  return {
    name: evaluation.name, role: evaluation.role, kind: evaluation.kind,
    project: evaluation.project, repository: evaluation.repository,
    sourceCommit: manifest.sourceCommit,
    seed: manifest.seed?.patch ? '' : JSON.stringify(manifest.seed, null, 2),
    seedCommitted: manifest.seedCommitted,
    solution: manifest.solution?.patch ? '' : JSON.stringify(manifest.solution ?? null, null, 2),
    hiddenCommit: manifest.hiddenCommit,
    hiddenPaths: (manifest.hiddenPaths ?? []).join('\n'),
    prompt: manifest.prompt, readOnly: manifest.readOnly,
    progressFile: manifest.progressFile ?? '', notes: '[]', setup: manifest.setup,
    checks: JSON.stringify(manifest.checks, null, 2), checkPatches: '{}',
    ticks: JSON.stringify(manifest.ticks, null, 2),
    signal: manifest.signal ?? '',
    referenceSec: String(manifest.referenceSec), timeLimitSec: String(manifest.timeLimitSec),
  };
}

const parseJsonField = (text, field, errors) => {
  try {
    return JSON.parse(text === '' ? 'null' : text);
  } catch {
    errors.push({ field, message: 'Use JSON for this field' });
    return undefined;
  }
};

function formToBody(form) {
  const errors = [];
  const seed = parseJsonField(form.seed, 'seed', errors);
  const solution = parseJsonField(form.solution, 'solution', errors);
  const notes = parseJsonField(form.notes, 'notes', errors);
  const checks = parseJsonField(form.checks, 'checks', errors);
  const checkPatches = parseJsonField(form.checkPatches, 'checkPatches', errors);
  const ticks = parseJsonField(form.ticks, 'ticks', errors);
  if (errors.length > 0) throw new EvalApiError('One or more fields failed validation.', { errors });
  return {
    name: form.name, role: form.role, kind: form.kind, project: form.project, repository: form.repository,
    sourceCommit: form.sourceCommit, seed, seedCommitted: form.seedCommitted, solution,
    hidden: { commit: form.hiddenCommit, paths: form.hiddenPaths.split('\n').map((line) => line.trim()).filter(Boolean) },
    prompt: form.prompt, readOnly: form.readOnly,
    progressFile: form.progressFile.trim() === '' ? null : form.progressFile.trim(),
    notes, setup: form.setup, checks, checkPatches, ticks,
    signal: form.signal === '' ? null : form.signal,
    referenceSec: Number(form.referenceSec), timeLimitSec: Number(form.timeLimitSec),
  };
}

/** Which form field a backend error belongs to; check and tick errors show at their list. */
function fieldOf(error) {
  if (typeof error?.field !== 'string') return 'form';
  const top = error.field.split(/[.[ ]/)[0];
  if (['checks', 'checkPatches', 'ticks', 'notes'].includes(top)) return top;
  return error.field;
}

const messageOf = (failure) => failure?.message ?? 'Something went wrong. Please try again.';

/** The terminal sessions a pipeline run view names; anything else is not a session. */
function sessionIdsOf(view) {
  if (view === null || typeof view !== 'object' || !Array.isArray(view.steps)) return [];
  const ids = [];
  for (const step of view.steps) {
    if (typeof step?.sessionId === 'string' && step.sessionId) ids.push(step.sessionId);
    for (const prior of Array.isArray(step?.priorSessionIds) ? step.priorSessionIds : []) {
      if (typeof prior === 'string' && prior) ids.push(prior);
    }
  }
  return [...new Set(ids)];
}

function formatMs(ms) {
  if (ms === null || ms === undefined) return null;
  if (ms < 1000) return `${ms} ms`;
  return `${Math.round(ms / 1000)} s`;
}

/** Notes of the eval run's pipeline run, read-only. */
function EvalRunNotes({ pipelineRunId, showToast }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ status: 'idle', notes: [], error: null });
  const load = useCallback(async () => {
    setState({ status: 'loading', notes: [], error: null });
    try {
      const body = await listRunNotes(pipelineRunId, 0);
      if (!body || !Array.isArray(body.notes)) throw new Error('Invalid run notes response');
      setState({ status: 'idle', notes: body.notes, error: null });
    } catch (failure) {
      setState({ status: 'failed', notes: [], error: messageOf(failure) });
      showToast({ type: 'error', message: messageOf(failure) });
    }
  }, [pipelineRunId, showToast]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  if (!pipelineRunId) return <p className="pipeline-eval-muted">No pipeline run recorded.</p>;
  return (
    <div>
      <Button onClick={() => setOpen((value) => !value)}>Notes</Button>
      {open && state.status === 'failed' && <p role="alert" className="pipeline-error">{state.error}</p>}
      {open && state.status === 'idle' && state.notes.length === 0 && <p className="pipeline-empty">No notes.</p>}
      {open && state.notes.map((note, index) => (
        <div key={note.id ?? index} className="pipeline-eval-note">
          <strong>{[note.stepName, Number.isInteger(note.pass) ? `pass ${note.pass}` : null].filter(Boolean).join(', ')}</strong>
          {note.summary && <p>{note.summary}</p>}
          {typeof note.content === 'string' && note.content && <NoteContent content={note.content} />}
        </div>
      ))}
    </div>
  );
}

/** The eval run's agent terminal, read-only: it observes and never types. */
function EvalRunTerminal({ pipelineRunId, showToast }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ status: 'idle', sessions: [], error: null });
  const load = useCallback(async () => {
    setState({ status: 'loading', sessions: [], error: null });
    try {
      setState({ status: 'idle', sessions: sessionIdsOf(await getPipelineRun(pipelineRunId)), error: null });
    } catch (failure) {
      setState({ status: 'failed', sessions: [], error: messageOf(failure) });
      showToast({ type: 'error', message: messageOf(failure) });
    }
  }, [pipelineRunId, showToast]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  if (!pipelineRunId) return <p className="pipeline-eval-muted">No pipeline run recorded.</p>;
  return (
    <div>
      <Button onClick={() => setOpen((value) => !value)}>Terminal</Button>
      {open && state.status === 'failed' && <p role="alert" className="pipeline-error">{state.error}</p>}
      {open && state.status === 'idle' && state.sessions.length === 0 && (
        <p className="pipeline-eval-muted">The run's terminals were closed at scoring.</p>
      )}
      {open && state.sessions.map((sessionId) => (
        <div key={sessionId} className="pipeline-eval-terminal">
          <p className="pipeline-eval-muted">{sessionId} (read-only)</p>
          <Terminal sessionId={sessionId} cwd="/" isVisible readOnly />
        </div>
      ))}
    </div>
  );
}

/** One eval run: its verdict, its check results and ticks, its notes and terminal. */
function EvalRunEntry({ run, showToast }) {
  const [open, setOpen] = useState(false);
  const results = run.results;
  const active = formatMs(run.activeMs);
  return (
    <div className="pipeline-eval-run">
      <div className="pipeline-eval-run-head">
        <Button onClick={() => setOpen((value) => !value)}>Run {run.ordinal}</Button>
        <span className="pipeline-eval-state">{run.state}</span>
        {run.reason && <span className="pipeline-eval-reason">{run.reason}</span>}
        {results?.signal && <span className="pipeline-eval-signal">signal {results.signal}</span>}
        {active && <span className="pipeline-eval-muted">{active}</span>}
      </div>
      {open && (
        <div className="pipeline-eval-run-details">
          {results === null && <p className="pipeline-eval-muted">Not scored: the run never reached its step.</p>}
          {results !== null && results.checks.map((check) => (
            <div key={check.checkId} className="pipeline-eval-check">
              <strong>{check.checkId}</strong>
              <span>expected {check.expected}, observed {check.observed}, {check.ms} ms{check.timedOut ? ', timed out' : ''}</span>
              {check.tail && <pre className="pipeline-eval-tail">{check.tail}</pre>}
            </div>
          ))}
          {results !== null && results.ticks.map((tick) => (
            <p key={tick.task} className="pipeline-eval-tick">
              {tick.task}: expected {tick.expected}, actual {tick.actual ?? 'not found'}
            </p>
          ))}
          <EvalRunNotes pipelineRunId={run.pipelineRunId} showToast={showToast} />
          <EvalRunTerminal pipelineRunId={run.pipelineRunId} showToast={showToast} />
        </div>
      )}
    </div>
  );
}

/** A case's eval runs, read from the backend when opened. */
function EvalCaseRuns({ evaluation, showToast }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ status: 'idle', runs: [], error: null });
  const load = useCallback(async () => {
    setState({ status: 'loading', runs: [], error: null });
    try {
      setState({ status: 'idle', runs: await listEvalRuns({ caseId: evaluation.id }), error: null });
    } catch (failure) {
      setState({ status: 'failed', runs: [], error: messageOf(failure) });
      showToast({ type: 'error', message: messageOf(failure) });
    }
  }, [evaluation.id, showToast]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  return (
    <div>
      <Button onClick={() => setOpen((value) => !value)}>Runs</Button>
      {open && state.status === 'failed' && <p role="alert" className="pipeline-error">{state.error}</p>}
      {open && state.status === 'idle' && state.runs.length === 0 && <p className="pipeline-empty">No eval runs yet.</p>}
      {open && state.runs.map((run) => <EvalRunEntry key={run.id} run={run} showToast={showToast} />)}
    </div>
  );
}

/**
 * Settings → Workflows → Evals: the cases of every role with state and last
 * validation, and the create/edit form with Validate, Retire, Restore and Delete.
 * The backend owns every field; the lists are read back from it.
 */
export default function EvalCases({ agents, active = false, draft, batchId }) {
  const { showToast } = useToast();
  const [evaluations, setEvaluations] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [roleFilter, setRoleFilter] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState({});

  const load = useCallback(async () => {
    try {
      setEvaluations(await listEvalCases(roleFilter ? { role: roleFilter } : {}));
      setLoadError(null);
    } catch (failure) {
      setLoadError(messageOf(failure));
      showToast({ type: 'error', message: messageOf(failure) });
    }
  }, [roleFilter, showToast]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!draft) return;
    setEditing(null);
    setForm({
      ...emptyForm(), ...draft, notes: JSON.stringify(draft.notes, null, 2),
      progressFile: draft.progressFile ?? '', referenceSec: String(draft.referenceSec), timeLimitSec: String(draft.timeLimitSec),
    });
    setFieldErrors({});
    setFormError(null);
    setFormOpen(true);
  }, [draft]);

  // UI inputs hand the text back; checkboxes hand the event.
  const set = (name) => (value) => setForm((current) => ({ ...current, [name]: value }));
  const toggle = (name) => (event) => setForm((current) => ({ ...current, [name]: event.target.checked }));

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm());
    setFieldErrors({});
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (evaluation) => {
    setEditing(evaluation);
    setForm(formOf(evaluation));
    setFieldErrors({});
    setFormError(null);
    setFormOpen(true);
  };

  const failForm = (failure) => {
    const errors = Array.isArray(failure?.errors) ? failure.errors : [];
    const mapped = {};
    for (const error of errors) {
      const key = fieldOf(error);
      mapped[key] = mapped[key] ? [...mapped[key], error] : [error];
    }
    setFieldErrors(mapped);
    setFormError(messageOf(failure));
    showToast({ type: 'error', message: messageOf(failure) });
  };

  const save = async () => {
    setSaving(true);
    try {
      const body = formToBody(form);
      if (editing) {
        await updateEvalCase(editing.id, { ...body, revision: editing.revision });
        showToast({ type: 'success', message: `Case ${body.name} saved` });
      } else {
        await createEvalCase(body);
        showToast({ type: 'success', message: `Case ${body.name} created` });
      }
      setFormOpen(false);
      await load();
    } catch (failure) {
      failForm(failure);
    } finally {
      setSaving(false);
    }
  };

  const act = async (evaluation, label, work) => {
    setBusy((current) => ({ ...current, [`${evaluation.id}:${label}`]: true }));
    try {
      await work();
      showToast({ type: 'success', message: `${label} succeeded for ${evaluation.name}` });
      await load();
    } catch (failure) {
      // A failed validation still returns its problems: show them in words.
      if (label === 'Validate' && failure instanceof EvalApiError && failure.validation) {
        setEvaluations((current) => (current ?? []).map((entry) => (
          entry.id === evaluation.id ? { ...entry, validation: failure.validation, state: 'draft' } : entry)));
        showToast({ type: 'error', message: failure.validation.problems.join(' ') || messageOf(failure) });
      } else {
        showToast({ type: 'error', message: messageOf(failure) });
      }
    } finally {
      setBusy((current) => ({ ...current, [`${evaluation.id}:${label}`]: false }));
    }
  };

  const validate = (evaluation) => act(evaluation, 'Validate', async () => {
    const record = await validateEvalCase(evaluation.id);
    setEvaluations((current) => (current ?? []).map((entry) => (
      entry.id === evaluation.id
        ? { ...entry, validation: record, state: record.passed ? 'ready' : 'draft' } : entry)));
    if (!record.passed) {
      const failure = new EvalApiError(record.problems.join(' ') || 'Validation failed');
      failure.validation = record;
      throw failure;
    }
  });

  const retire = (evaluation) => act(evaluation, 'Retire', () => setEvalCaseState(evaluation.id, { state: 'retired', revision: evaluation.revision }));
  const restore = (evaluation) => act(evaluation, 'Restore', () => setEvalCaseState(evaluation.id, { state: 'draft', revision: evaluation.revision }));
  const remove = (evaluation) => act(evaluation, 'Delete', () => deleteEvalCase(evaluation.id));

  const grouped = new Map();
  for (const evaluation of evaluations ?? []) {
    if (!grouped.has(evaluation.role)) grouped.set(evaluation.role, []);
    grouped.get(evaluation.role).push(evaluation);
  }

  const errorsFor = (name) => fieldErrors[name] ?? [];
  const errorText = (name) => errorsFor(name).map((error) => ('field' in error ? `${error.field}: ${error.message}` : error.message)).join(' ');

  // A stored patch or note lives in a file, not a field: the case's own record says only
  // that it exists, so the form must say that leaving the field empty removes it.
  const storedNotes = editing?.manifest?.notes?.length ?? 0;
  const storedSeed = editing?.manifest?.seed?.patch === true;
  const storedSolution = editing?.manifest?.solution?.patch === true;

  const jsonField = (name, label, hint) => (
    <Field label={label} hint={hint} error={errorText(name) || undefined}>
      <TextArea label={label} value={form[name]} onChange={set(name)} rows={4} invalid={errorsFor(name).length > 0} spellCheck={false} />
    </Field>
  );

  return (
    <div>
      <section className="pipeline-section">
        <h3>Eval cases</h3>
        <p className="pipeline-hint">One step of real work with a known answer, per role. Nothing runs until a case validates.</p>
        <div className="pipeline-eval-filters">
          <Field label="Role filter">
            <TextInput label="Role filter" value={roleFilter} onChange={setRoleFilter} placeholder="All roles" />
          </Field>
          <Button variant="accent" onClick={openCreate}>New case</Button>
        </div>
        {loadError && <p role="alert" className="pipeline-error">{loadError}</p>}
        {evaluations === null && !loadError && <p className="pipeline-empty" role="status">Loading…</p>}
        {evaluations !== null && evaluations.length === 0 && <p className="pipeline-empty">No eval cases yet.</p>}
        {[...grouped.entries()].map(([role, entries]) => (
          <div key={role} className="pipeline-eval-role">
            <h4>{role}</h4>
            {entries.map((evaluation) => (
              <div key={evaluation.id} className="pipeline-eval-case">
                <div className="pipeline-eval-case-head">
                  <strong>{evaluation.name}</strong>
                  <span className="pipeline-eval-kind">{evaluation.kind}</span>
                  <span className="pipeline-eval-state">{evaluation.state}</span>
                  <span className="pipeline-eval-revision">rev {evaluation.revision}</span>
                </div>
                {evaluation.validation
                  ? (evaluation.validation.passed
                    ? <p className="pipeline-eval-validation">Validation passed</p>
                    : evaluation.validation.problems.map((problem, index) => (
                      <p key={index} className="pipeline-eval-problem">{problem}</p>)))
                  : <p className="pipeline-eval-validation">Not validated</p>}
                <div className="pipeline-eval-actions">
                  <Button onClick={() => openEdit(evaluation)}>Edit</Button>
                  <Button onClick={() => validate(evaluation)} disabled={Boolean(busy[`${evaluation.id}:Validate`])}>Validate</Button>
                  {evaluation.state === 'retired'
                    ? <Button onClick={() => restore(evaluation)}>Restore</Button>
                    : <Button onClick={() => retire(evaluation)}>Retire</Button>}
                  <Button onClick={() => remove(evaluation)}>Delete</Button>
                </div>
                <EvalCaseRuns evaluation={evaluation} showToast={showToast} />
              </div>
            ))}
          </div>
        ))}
      </section>

      {agents && <EvalBatches batchId={batchId} agents={agents} role={roleFilter} active={active} cases={evaluations}
        renderRun={(run) => <EvalRunEntry run={run} showToast={showToast} />} />}

      {formOpen && (
        <Dialog title={editing ? `Edit ${editing.name}` : 'New eval case'} onClose={() => setFormOpen(false)}
          footer={<><Button onClick={() => setFormOpen(false)}>Cancel</Button><Button variant="accent" onClick={save} disabled={saving}>{saving ? 'Saving…' : editing ? 'Save case' : 'Create case'}</Button></>}
          width={640}>
          {formError && <p role="alert" className="pipeline-error">{formError}</p>}
          <Field label="Name" error={errorText('name') || undefined}>
            <TextInput label="Name" value={form.name} onChange={set('name')} maxLength={80} invalid={errorsFor('name').length > 0} />
          </Field>
          <Field label="Role" hint={editing ? 'A case keeps the role it was created for.' : 'The role this case evaluates, as named in the team.'} error={errorText('role') || undefined}>
            <TextInput label="Role" value={form.role} onChange={set('role')} maxLength={32} disabled={Boolean(editing)} invalid={errorsFor('role').length > 0} />
          </Field>
          <Field label="Kind" hint={editing ? 'A case keeps the kind it was created with.' : undefined} error={errorText('kind') || undefined}>
            <Select label="Kind" value={form.kind} onChange={set('kind')} disabled={Boolean(editing)}>
              {KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
            </Select>
          </Field>
          <Field label="Project" hint={editing ? 'A case stays with the project it was cut from.' : undefined} error={errorText('project') || undefined}>
            <TextInput label="Project" value={form.project} onChange={set('project')} disabled={Boolean(editing)} invalid={errorsFor('project').length > 0} />
          </Field>
          <Field label="Repository" hint={editing ? 'A case stays with the repository it was cut from.' : undefined} error={errorText('repository') || undefined}>
            <TextInput label="Repository" value={form.repository} onChange={set('repository')} disabled={Boolean(editing)} invalid={errorsFor('repository').length > 0} />
          </Field>
          <Field label="Source commit" hint="40 hexadecimal characters." error={errorText('sourceCommit') || undefined}>
            <TextInput label="Source commit" value={form.sourceCommit} onChange={set('sourceCommit')} invalid={errorsFor('sourceCommit').length > 0} spellCheck={false} />
          </Field>
          {jsonField('seed', 'Seed', storedSeed
            ? 'Stored as a patch file: re-paste its text to keep it; left empty, the seed is removed.'
            : 'null, { "from", "to" } commits or { "patch" } text.')}
          <Field label="Seed committed">
            <input type="checkbox" aria-label="Seed committed" checked={form.seedCommitted} onChange={toggle('seedCommitted')} />
          </Field>
          {jsonField('solution', 'Solution', storedSolution
            ? 'Stored as a patch file: re-paste its text to keep it; left empty, the solution is removed.'
            : 'The reference answer (required for developer and reviewer cases).')}
          <Field label="Hidden commit" error={errorText('hidden') || undefined}>
            <TextInput label="Hidden commit" value={form.hiddenCommit} onChange={set('hiddenCommit')} invalid={errorsFor('hidden').length > 0} spellCheck={false} />
          </Field>
          <Field label="Hidden paths" hint="One repository path per line." error={errorText('hidden') || undefined}>
            <TextArea label="Hidden paths" value={form.hiddenPaths} onChange={set('hiddenPaths')} rows={2} invalid={errorsFor('hidden').length > 0} spellCheck={false} />
          </Field>
          <Field label="Prompt" error={errorText('prompt') || undefined}>
            <TextArea label="Prompt" value={form.prompt} onChange={set('prompt')} rows={4} invalid={errorsFor('prompt').length > 0} />
          </Field>
          <Field label="Read-only step">
            <input type="checkbox" aria-label="Read-only step" checked={form.readOnly} onChange={toggle('readOnly')} />
          </Field>
          <Field label="Progress file" error={errorText('progressFile') || undefined}>
            <TextInput label="Progress file" value={form.progressFile} onChange={set('progressFile')} invalid={errorsFor('progressFile').length > 0} spellCheck={false} />
          </Field>
          {jsonField('notes', 'Notes', storedNotes > 0
            ? `This case stores ${storedNotes} note${storedNotes === 1 ? '' : 's'}: re-paste them to keep them, or leave [] to remove them.`
            : 'A list of { "name", "content" }.')}
          <Field label="Setup step first">
            <input type="checkbox" aria-label="Setup step first" checked={form.setup} onChange={toggle('setup')} />
          </Field>
          {jsonField('checks', 'Checks', '1–40 checks of §4.3.')}
          {jsonField('checkPatches', 'Check patches', 'Patch text per check with patch true; re-paste when editing.')}
          {jsonField('ticks', 'Ticks', '0–40 task ticks.')}
          <Field label="Signal" error={errorText('signal') || undefined}>
            <Select label="Signal" value={form.signal} onChange={set('signal')}>
              {SIGNALS.map((signal) => <option key={signal} value={signal}>{signal === '' ? 'Either' : signal}</option>)}
            </Select>
          </Field>
          <Field label="Reference seconds" error={errorText('referenceSec') || undefined}>
            <TextInput label="Reference seconds" value={form.referenceSec} onChange={set('referenceSec')} inputMode="numeric" invalid={errorsFor('referenceSec').length > 0} />
          </Field>
          <Field label="Time limit seconds" error={errorText('timeLimitSec') || undefined}>
            <TextInput label="Time limit seconds" value={form.timeLimitSec} onChange={set('timeLimitSec')} inputMode="numeric" invalid={errorsFor('timeLimitSec').length > 0} />
          </Field>
          {errorsFor('form').length > 0 && <p role="alert" className="pipeline-error">{errorText('form')}</p>}
        </Dialog>
      )}
    </div>
  );
}
