import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button, IconButton, Note, SegmentedControl } from '../ui/index.jsx';
import { readCrewModels, readCrewSettings, saveCrewSettings } from '../../utils/crewSettings';
import { DEVELOPMENT_PROFILE_RULE, isDevelopmentProfileName } from '../../../../shared/pipeline-definitions.mjs';
import { useToast } from '../ToastContext';
import { StarterRecord, StarterRule, useCrewStarters } from './CrewStarters';
import { OtherErrors, SelectField, TextField, errorsByField, failureMessage } from './definitionForm';

const cliLabels = new Map([
  ['agy', 'Antigravity (agy)'],
  ['cursor', 'Cursor (native)'],
  ['grok', 'Grok Build'],
]);

const STAFFING = [
  { value: 'fixed', label: 'You choose the line-up' },
  { value: 'self', label: 'The agents decide' },
];
const LIMITS = [
  ['active', 'Most agents at once'],
  ['total', 'Most agents started in a round'],
  ['minutes', 'Minutes per round'],
  ['tokens', 'Tokens per round (blank: no limit)'],
];
const DETAILS = [
  ['turnMinutes', 'Minutes per turn'],
  ['turnsPerPiece', 'Turns per piece of work'],
];

/** The form keeps numbers as typed: a half-typed one is reported by the save, never changed. */
const toForm = profile => ({
  ...profile,
  members: profile.members.map(member => ({ ...member, count: String(member.count) })),
  limits: Object.fromEntries(Object.entries(profile.limits).map(([field, value]) => [field, value === null ? '' : String(value)])),
});
const toNumber = text => (/^\d+$/.test(text.trim()) ? Number(text) : text);
const toProfile = form => ({
  ...form,
  members: form.members.map(member => ({ ...member, count: toNumber(member.count) })),
  limits: Object.fromEntries(Object.entries(form.limits).map(([field, text]) => [field, field === 'tokens' && text.trim() === '' ? null : toNumber(text)])),
});
const toForms = profiles => Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, toForm(profile)]));
const toProfiles = forms => Object.fromEntries(Object.entries(forms).map(([name, form]) => [name, toProfile(form)]));

const LAUNCHES = /(?:^|[\s/'"])codedeck-crew(?:\.mjs)?['"]?\s+run(?:\s|$)/;
const INTERACTIVE = /^--profile\s+(['"]?)([^'"\s]+)\1$/;

function launchProfile(agent) {
  const match = LAUNCHES.exec(agent.launchCommand);
  if (!match) return null;
  return INTERACTIVE.exec(agent.launchCommand.slice(match.index + match[0].length).trim())?.[2];
}

/** Whether this agent has the work built and checked by its own members, also with automatic development off. */
export const buildsWithOwnChecks = agent => LAUNCHES.test(agent.launchCommand);
export const SELF_CHECKED_NOTE = 'Crew builds this run and checks its own work, so no check is planned after a number of phases.';

/** An agent as its model, without the plan or provider some models are written with. */
const agentName = ({ model, count }) => `${model.split('/').at(-1)}${count > 1 ? ` ×${count}` : ''}`;

/**
 * Preview only. The server resolves the saved agent again when starting the run. `chosen` is the
 * profile picked for one run; `profile` is the saved one the Crew agent names, or null.
 */
function developmentAssignment(settings, agents, chosen) {
  if (!settings.enabled || settings.revision === null) return null;
  const launchers = agents.filter(agent => LAUNCHES.test(agent.launchCommand));
  const choice = { toggleLabel: 'Use Crew', profileLabel: 'Crew profile', launcherIds: launchers.map(agent => agent.id) };
  if (launchers.length !== 1) return { ...choice, problem: 'Develop needs exactly one saved Crew agent in Settings → Agents.' };
  const [agent] = launchers;
  const named = launchProfile(agent);
  const badCommand = 'Set the Crew agent command to end in run --profile <name> using a saved profile in Settings → Agents.';
  if (!named) return { ...choice, problem: badCommand };
  choice.label = `Crew · ${agent.name}${chosen === undefined ? '' : ` · ${chosen}`}`;
  choice.profile = Object.hasOwn(settings.profiles, named) ? named : null;
  choice.profiles = Object.entries(settings.profiles).map(([name, profile]) => (
    { name, staffing: profile.staffing, agents: profile.members.map(agentName), problem: capacity(profile).most < 2 ? PAIR_REQUIRED : null }));
  const used = choice.profiles.find(item => item.name === (chosen ?? named));
  if (!used) return { ...choice, problem: chosen === undefined ? badCommand : `Crew profile ${chosen} is no longer saved in Settings → Agents.` };
  return used.problem ? { ...choice, problem: used.problem } : choice;
}

export async function readDevelopmentAssignment(agents, chosen) {
  return developmentAssignment(await readCrewSettings(), agents, chosen);
}

const PAIR_REQUIRED = 'Automatic development requires at least two agents. Increase the limits or member count, or clear “Use Crew” for this run.';

function capacity({ staffing, limits, members }) {
  const listed = members.reduce((sum, member) => sum + Number(member.count), 0);
  const limit = Math.min(Number(limits.active), Number(limits.total));
  return { listed, most: staffing === 'self' ? limit : Math.min(limit, listed) };
}

function sizeInWords(form) {
  const { most, listed } = capacity(form);
  if (!(most >= 1)) return null;
  if (most < 2) return PAIR_REQUIRED;
  const detail = form.staffing === 'self' ? ' Agents split the work. The scheduler assigns developers to each independent task as it becomes ready.'
    : listed > most ? ` The line-up lists ${listed} agents.` : '';
  return `Develop assigns at least two developers to parallel tasks in separate terminals, with at most ${most} agents at once. Reviews run in Verify.${detail}`;
}

/** Asks for the name of a new profile, which starts as a copy of `source`. */
function NewProfile({ source, taken, disabled, onCreate }) {
  const [name, setName] = useState(null);
  const [error, setError] = useState(null);
  const close = () => { setName(null); setError(null); };
  if (name === null) return <div><Button size="small" disabled={disabled} onClick={() => setName('')}><Plus size={12} /> New profile</Button></div>;
  const create = () => {
    const wanted = name.trim();
    if (!isDevelopmentProfileName(wanted)) return setError(DEVELOPMENT_PROFILE_RULE);
    if (taken.includes(wanted)) return setError(`There is already a profile named ${wanted}`);
    close();
    return onCreate(wanted);
  };
  return (
    <div className="pipeline-field">
      <TextField label="Name of the new profile" caption={`Name of the new profile, a copy of ${source}`} value={name} autoFocus error={error}
        onChange={(text) => { setName(text); setError(null); }}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); create(); } }} />
      <div className="pipeline-form-actions">
        <Button size="small" onClick={close}>Cancel</Button>
        <Button size="small" variant="primary" disabled={disabled} onClick={create}>Create profile</Button>
      </div>
    </div>
  );
}

/** Not a model: no name of one holds a space. */
const ANOTHER = 'another model';
/** Not a member: no name of one holds a space. */
const OWN_REPORTER = 'an agent of its own';

/** One agent's model: chosen from what its CLI offers, or typed. `offer` is undefined while the lists are read. */
function ModelField({ who, value, offer, onChange, error }) {
  const [typing, setTyping] = useState(false);
  const label = `Model of ${who}`;
  if (offer === undefined) {
    return <SelectField label={label} caption="Model" value={value} disabled error={error} onChange={onChange}><option value={value}>{value || 'Reading the models…'}</option></SelectField>;
  }
  if (typing || offer.models.length === 0) {
    return (
      <div className="pipeline-field">
        <TextField label={label} caption="Model" value={value} onChange={onChange} error={error} />
        {offer.models.length > 0
          ? <Button variant="link" size="small" aria-label={`Choose the model of ${who} from the list`} onClick={() => setTyping(false)}>Choose from the list</Button>
          : <span className="pipeline-hint">{offer.problem}</span>}
      </div>
    );
  }
  // OpenCode names a model after who serves it, and lists hundreds.
  const groups = Map.groupBy(offer.models, model => (model.includes('/') ? model.slice(0, model.indexOf('/')) : ''));
  const options = models => models.map(model => <option key={model} value={model}>{model}</option>);
  return (
    <SelectField label={label} caption="Model" value={value} error={error} onChange={model => (model === ANOTHER ? setTyping(true) : onChange(model))}>
      {value === '' && <option value="" disabled>Choose a model</option>}
      {value !== '' && !offer.models.includes(value) && <option value={value}>{value} (not in the list)</option>}
      {[...groups].map(([group, models]) => (group === '' ? options(models) : <optgroup key={group} label={group}>{options(models)}</optgroup>))}
      <option value={ANOTHER}>Another model…</option>
    </SelectField>
  );
}

/**
 * Settings → Agents: whether crews (several agents building one phase together) may start, and how
 * large each kind may become. The crew program holds the rules; what is shown is what it answered.
 */
export default function CrewSettings({ agents, active = false, onDirtyChange }) {
  const { showToast } = useToast();
  const [saved, setSaved] = useState(null);
  const [forms, setForms] = useState(null);
  const [selected, setSelected] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [offered, setOffered] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const dirty = saved !== null && JSON.stringify(forms) !== JSON.stringify(toForms(saved.profiles));
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);

  const show = useCallback((settings) => {
    setSaved(settings);
    setForms(toForms(settings.profiles));
    setSelected(current => (current !== null && Object.hasOwn(settings.profiles, current) ? current : Object.keys(settings.profiles)[0] ?? null));
    setErrors({});
  }, []);
  const load = useCallback(async () => {
    setLoadError(null);
    try {
      show(await readCrewSettings());
    } catch (failure) {
      const message = failureMessage(failure);
      setLoadError(message);
      showToast({ type: 'error', message });
    }
  }, [show, showToast]);
  // Refresh machine-wide settings when opening the tab, preserving any draft.
  useEffect(() => { if (active && !dirtyRef.current) load(); }, [active, load]);

  // Apart from the settings: one CLI takes seconds to list its models, and the form need not wait for it.
  useEffect(() => {
    if (!active) return undefined;
    let current = true;
    readCrewModels().then(
      (models) => { if (current) setOffered(models); },
      (failure) => {
        if (!current) return;
        const problem = failureMessage(failure);
        showToast({ type: 'error', message: problem });
        setOffered(problem);
      },
    );
    return () => { current = false; };
  }, [active, showToast]);
  // A profile that is only a draft has started nothing.
  const starters = useCrewStarters(active && saved !== null && selected !== null && Object.hasOwn(saved.profiles, selected) ? selected : null, saved?.revision);
  const offerOf = (provider) => {
    if (offered === null) return undefined;
    return typeof offered === 'string' ? { models: [], problem: offered } : offered.get(provider) ?? { models: [], problem: `No models are listed for ${provider}` };
  };

  const save = async (settings, message, done) => {
    setSaving(true);
    setErrors({});
    try {
      done(await saveCrewSettings(settings));
      showToast({ type: 'success', message });
    } catch (failure) {
      showToast({ type: 'error', message: failureMessage(failure) });
      setErrors(errorsByField(failure.errors ?? []));
    } finally {
      setSaving(false);
    }
  };
  // The switch saves by itself, with the saved profiles: a draft below stays a draft.
  const toggle = () => save({ enabled: !saved.enabled, profiles: saved.profiles, revision: saved.revision },
    saved.enabled ? 'Crews are off. One that is already working finishes.' : 'Crews are on', setSaved);
  const saveForms = () => save({ enabled: saved.enabled, profiles: toProfiles(forms), revision: saved.revision }, 'Crew settings saved', show);

  if (loadError) {
    return (
      <section className="pipeline-section" aria-labelledby="crew-settings">
        <h3 id="crew-settings">Crew</h3>
        <div className="pipeline-load-error"><span role="alert">{loadError}</span><Button onClick={load} aria-label="Read the crew settings again">Retry</Button></div>
      </section>
    );
  }
  if (saved === null) return <p role="status" className="pipeline-empty">Reading the crew settings…</p>;

  const form = selected === null ? null : forms[selected];
  const at = `profiles.${selected}`;
  const errorAt = field => errors[`${at}.${field}`];
  const change = more => setForms(current => ({ ...current, [selected]: { ...current[selected], ...more } }));
  const setLimit = field => value => change({ limits: { ...form.limits, [field]: value } });
  const setMember = (index, more) => change({ members: form.members.map((member, i) => (i === index ? { ...member, ...more } : member)) });
  const rename = (index, name) => change({
    members: form.members.map((member, i) => (i === index ? { ...member, name } : member)),
    // A reporter that is one of the members stays that member, whatever it is called.
    ...(form.reporter === form.members[index].name && { reporter: name }),
  });
  const addMember = () => {
    let number = form.members.length + 1;
    while (form.members.some(member => member.name === `member-${number}`)) number += 1;
    change({ members: [...form.members, { name: `member-${number}`, provider: saved.providers[0].id, model: '', effort: null, count: '1' }] });
  };
  const removeMember = (index) => {
    const members = form.members.filter((_, i) => i !== index);
    change({ members, ...(form.reporter === form.members[index].name && { reporter: members[0].name }) });
  };
  const reporter = typeof form?.reporter === 'object' ? form.reporter : null;
  const setReporter = more => change({ reporter: { ...reporter, ...more } });
  const chooseReporter = (name) => {
    if (name !== OWN_REPORTER) return change({ reporter: name });
    const { provider, model, effort } = form.members.find(member => member.name === form.reporter);
    return change({ reporter: { provider, model, effort } });
  };
  const limitField = ([field, caption]) => (
    <TextField key={field} label={caption} caption={caption} inputMode="numeric" value={form.limits[field]} onChange={setLimit(field)} error={errorAt(`limits.${field}`)} />
  );
  const users = selected === null ? [] : agents.filter(agent => launchProfile(agent) === selected).map(agent => agent.name);
  const assignment = developmentAssignment(saved, agents);
  const shown = form === null ? [] : [
    ...[...LIMITS, ...DETAILS].map(([field]) => `${at}.limits.${field}`), `${at}.reporter`, ...(reporter ? ['provider', 'model', 'effort'].map(field => `${at}.reporter.${field}`) : []),
    ...form.members.flatMap((_, index) => ['name', 'provider', 'model', 'effort', 'count'].map(field => `${at}.members[${index}].${field}`)),
  ];

  return (
    <section className="pipeline-section" aria-labelledby="crew-settings">
      <h3 id="crew-settings">Crew</h3>
      <p className="pipeline-hint">
        In new and resumed workflows, Crew handles Develop steps and any step with the Developer role when enabled.
        This overrides team and step assignments. Where available, clear “Use Crew” in Run workflow or Change team to opt out for one run.
        Members work on the selected host without asking for approval and have your permissions there.
      </p>
      <p className="pipeline-hint">These settings apply to all projects on local and remote hosts. Use exactly one saved Crew agent.</p>
      <p className="pipeline-hint">
        Crew looks for test and build commands in the selected repository. If it’s empty or contains only documentation,
        Crew can set up the project and must show a test fail and then pass before development continues.
        Existing projects and diagnosis runs require checks before they can start.
      </p>
      <div className="pipeline-item">
        <span className="pipeline-item-text">
          <span>{saved.revision === null ? 'Crew setup required' : `Crews are ${saved.enabled ? 'on' : 'off'}`}</span>
          <span className="pipeline-item-meta">
            {assignment ? assignment.problem ?? `${assignment.label} handles development.`
              : saved.revision === null ? 'Saving the first profile enables Crew.' : 'New runs use their assigned agents. Running crews finish their work.'}
          </span>
        </span>
        {saved.revision !== null && <Button size="small" disabled={saving} onClick={toggle}>{saved.enabled ? 'Switch crews off' : 'Switch crews on'}</Button>}
      </div>

      {form === null ? (
        <div style={{ marginTop: 12 }}>
          <p className="pipeline-empty">No crew is set up on this machine yet.</p>
          <Button onClick={() => { setForms(toForms(saved.example)); setSelected(Object.keys(saved.example)[0]); }}>Set up a crew</Button>
        </div>
      ) : (
        <div className="pipeline-form" style={{ marginTop: 12 }}>
          {Object.keys(forms).length > 1 && (
            <SelectField label="Crew profile" caption="Profile" value={selected} onChange={setSelected}>
              {Object.keys(forms).map(name => <option key={name} value={name}>{name}</option>)}
            </SelectField>
          )}
          <NewProfile source={selected} taken={Object.keys(forms)} disabled={saving}
            // A draft like any other change here: Save crew stores it, Discard changes drops it.
            onCreate={(name) => { setForms(current => ({ ...current, [name]: current[selected] })); setSelected(name); }} />
          <p className="pipeline-hint">
            <strong>{selected}</strong>{' · '}
            {users.length > 0 ? `used by ${users.join(', ')}` : <>no saved agent uses it: to use it, end the custom command of your Crew agent in <code>codedeck-crew.mjs run --profile {selected}</code></>}
          </p>
          <div className="pipeline-field">
            <span className="pipeline-field-caption" aria-hidden="true">Who decides how many agents work</span>
            <SegmentedControl label="Who decides how many agents work" value={form.staffing} options={STAFFING} onChange={staffing => change({ staffing })} />
          </div>
          <div className="pipeline-node-row">{LIMITS.map(limitField)}</div>
          {sizeInWords(form) && <Note role="status">{sizeInWords(form)} One more writes the report at the end of a round.</Note>}

          <h4 style={{ marginTop: 14 }}>{form.staffing === 'self' ? 'Developer models for automatic assignment' : 'Line-up'}</h4>
          <StarterRule starters={starters} />
          <ul className="pipeline-nodes">
            {form.members.map((member, index) => {
              const n = index + 1;
              const memberError = field => errorAt(`members[${index}].${field}`);
              const provider = saved.providers.find(one => one.id === member.provider);
              return (
                // Its place is its identity here: the name is being typed.
                <li className="pipeline-node" key={index}>
                  <div className="pipeline-node-row pipeline-team-member">
                    <TextField label={`Name of member ${n}`} caption="Name" value={member.name} onChange={name => rename(index, name)} error={memberError('name')} />
                    <SelectField label={`CLI of member ${n}`} caption="CLI" value={member.provider} error={memberError('provider')}
                      // Models and efforts belong to one CLI.
                      onChange={id => setMember(index, { provider: id, model: '', effort: null })}>
                      {saved.providers.map(one => <option key={one.id} value={one.id}>{cliLabels.get(one.id) ?? one.id}</option>)}
                    </SelectField>
                    <ModelField key={`${selected} ${member.provider} ${form.members.length}`} who={`member ${n}`} value={member.model} offer={offerOf(member.provider)} onChange={model => setMember(index, { model })} error={memberError('model')} />
                    <SelectField label={`Effort of member ${n}`} caption="Effort" value={member.effort ?? ''} error={memberError('effort')}
                      onChange={effort => setMember(index, { effort: effort === '' ? null : effort })}>
                      <option value="">CLI's default</option>
                      {(provider?.efforts ?? []).map(effort => <option key={effort} value={effort}>{effort}</option>)}
                    </SelectField>
                    {form.staffing === 'fixed' && (
                      <TextField label={`How many of member ${n}`} caption="How many" inputMode="numeric" value={member.count} onChange={count => setMember(index, { count })} error={memberError('count')} />
                    )}
                    {form.members.length > 1 && <IconButton tone="danger" aria-label={`Remove member ${n}`} onClick={() => removeMember(index)}><Trash2 size={13} /></IconButton>}
                  </div>
                  <StarterRecord starters={starters} member={member} />
                </li>
              );
            })}
          </ul>
          <Button size="small" onClick={addMember}><Plus size={12} /> Add an agent</Button>

          <div className="pipeline-node-row" style={{ marginTop: 12 }}>
            <SelectField label="Who writes the report" caption="Who writes the report" value={reporter ? OWN_REPORTER : form.reporter} onChange={chooseReporter} error={errorAt('reporter')}>
              {form.members.map((member, index) => <option key={index} value={member.name}>{member.name}</option>)}
              <option value={OWN_REPORTER}>An agent of its own</option>
            </SelectField>
            {reporter && (
              <>
                <SelectField label="CLI of the reporter" caption="CLI" value={reporter.provider} error={errorAt('reporter.provider')}
                  onChange={id => setReporter({ provider: id, model: '', effort: null })}>
                  {saved.providers.map(one => <option key={one.id} value={one.id}>{cliLabels.get(one.id) ?? one.id}</option>)}
                </SelectField>
                <ModelField key={`${selected} ${reporter.provider}`} who="the reporter" value={reporter.model} offer={offerOf(reporter.provider)} onChange={model => setReporter({ model })} error={errorAt('reporter.model')} />
                <SelectField label="Effort of the reporter" caption="Effort" value={reporter.effort ?? ''} error={errorAt('reporter.effort')}
                  onChange={effort => setReporter({ effort: effort === '' ? null : effort })}>
                  <option value="">CLI's default</option>
                  {(saved.providers.find(one => one.id === reporter.provider)?.efforts ?? []).map(effort => <option key={effort} value={effort}>{effort}</option>)}
                </SelectField>
              </>
            )}
            {DETAILS.map(limitField)}
          </div>
          <OtherErrors errors={errors} shownFields={shown} />
          <div className="pipeline-form-actions">
            <span className="pipeline-hint" style={{ margin: 0 }}>A change counts from the next round a crew starts.</span>
            <span className="pipeline-spacer" />
            {dirty && <Button disabled={saving} onClick={() => show(saved)}>Discard changes</Button>}
            <Button variant="primary" disabled={saving || !dirty} onClick={saveForms}>{saving ? 'Saving…' : 'Save crew'}</Button>
          </div>
        </div>
      )}
      {form === null && <OtherErrors errors={errors} shownFields={[]} />}
    </section>
  );
}
