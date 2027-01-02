import React, { useState } from 'react';
import { Check, Copy, GitBranch, Search } from 'lucide-react';
import { BRANCH_NAME_RULE, isNewWorktreeBranch } from '../../../../shared/pipeline-definitions.mjs';
import { Button, Field, IconButton, Select, TextInput } from '../ui/index.jsx';
import './WorktreeCandidatePicker.css';

const guidance = {
  missing: 'Restore the folder or choose another worktree.',
  in_use: 'Wait for the run to finish or choose another worktree.',
  base_unknown: 'Check out a base branch in the repository first.',
  unreadable: 'Check that Git can read this folder.',
  detached: 'Check that Git can read this folder before creating a branch.',
};

function canCreateBranch(entry) {
  return entry.reason?.code === 'detached' && entry.branch === null && entry.uncommittedCount !== null;
}

const stopSubmit = event => { if (event.key === 'Enter') event.preventDefault(); };

function BranchAction({ path, branchSuggestion, onCreateBranch, disabled, creatingBranch, branchError }) {
  const [name, setName] = useState(null);
  if (name === null) return <Button size="small" disabled={disabled} onClick={() => setName(branchSuggestion)}>
    <GitBranch size={14} aria-hidden /> Create branch
  </Button>;
  const valid = isNewWorktreeBranch(name);
  return <div className="worktree-branch">
    <Field label="Branch name" error={valid ? branchError : BRANCH_NAME_RULE}>
      <TextInput label="Branch name" value={name} onChange={setName} onKeyDown={stopSubmit}
        autoFocus disabled={disabled} invalid={!valid} maxLength={200} />
    </Field>
    <span>Your files and uncommitted changes will stay in this worktree.</span>
    <div className="worktree-actions">
      <Button size="small" disabled={disabled} onClick={() => setName(null)}>Cancel</Button>
      <Button variant="primary" size="small" disabled={disabled || !valid}
        onClick={() => onCreateBranch(path, name)}>{creatingBranch ? 'Creating…' : 'Confirm branch creation'}</Button>
    </div>
  </div>;
}

function PathLine({ path, disabled }) {
  const [copied, setCopied] = useState(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
    } catch {
      // Clipboard permission is controlled by the browser. The path remains selectable.
      setCopied(false);
    }
  }
  return <>
    <div className="worktree-path">
      <span>{path}</span>
      <IconButton title="Copy path" aria-label={`Copy path for ${path}`} disabled={disabled} onClick={copy}>
        <Copy size={13} aria-hidden />
      </IconButton>
    </div>
    {copied === true && <span role="status">Path copied.</span>}
    {copied === false && <span role="alert" className="ui-field-error">Could not copy. Select the path to copy it manually.</span>}
  </>;
}

function WorktreeRow({ entry, match, taskTitle, selected, disabled, choose }) {
  const id = entry.name === entry.repository ? entry.path.split('/').at(-2) : entry.name;
  const raw = (entry.branch ?? entry.name).split('/').at(-1).replace(/[-_]+/g, ' ');
  const title = match && taskTitle ? taskTitle : raw.charAt(0).toUpperCase() + raw.slice(1);
  const count = entry.uncommittedCount;
  const actionable = entry.selectable || canCreateBranch(entry);
  const summary = <>
    <span className="worktree-title">
      {selected && <Check size={14} aria-hidden />}
      <strong>{title}</strong>
      <code>{id}</code>
    </span>
    <span className="worktree-detail">
      {entry.branch ?? <span className="worktree-warning">No branch</span>}
      <span>{count === null ? 'Unreadable' : count === 0 ? 'Clean' : `${count} change${count === 1 ? '' : 's'}`}</span>
    </span>
  </>;
  return <div className="worktree-row" data-selected={selected}>
    {choose
      ? <button type="button" className="worktree-choice" aria-label={`Choose ${entry.path}`} aria-pressed={selected}
        disabled={disabled || !actionable} onClick={() => choose(entry.path)}>{summary}</button>
      : summary}
    <PathLine path={entry.path} disabled={disabled} />
    {!actionable && <div className="worktree-warning"><span>{entry.reason.message}</span> {guidance[entry.reason.code]}</div>}
  </div>;
}

function WorkflowPicker({ candidates, taskLocations, value, matches, taskTitle, onChange, disabled, ...branchProps }) {
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const selected = candidates.find(entry => entry.path === value);
  const byPath = new Map(matches.map(match => [match.path, match]));
  const locked = disabled || branchProps.creatingBranch;
  if (selected && !expanded) return <div className="worktree-picker">
    <div className="worktree-actions">
      <strong>{byPath.has(value) ? 'Found your todo here' : 'Selected worktree'}</strong>
      <Button variant="link" disabled={locked} onClick={() => setExpanded(true)}>Change location</Button>
    </div>
    <WorktreeRow key={value} entry={selected} match={byPath.get(value)} taskTitle={taskTitle} selected disabled={locked} />
    {canCreateBranch(selected) && <BranchAction key={`branch:${value}`} path={value} disabled={locked} {...branchProps} />}
  </div>;

  const query = search.trim().toLowerCase();
  const openTasks = taskLocations.filter(({ path, repository, branch, label }) => {
    const match = byPath.get(path);
    return [label, path, branch, branch.replace(/[-_]/g, ' '), repository, match?.progressFile, match?.input]
      .some(term => term?.toLowerCase().includes(query));
  });
  const groups = { 'Matches your todo': [], Available: [], 'Needs a branch': [], Unavailable: [] };
  for (const entry of candidates) {
    const match = byPath.get(entry.path);
    const terms = [entry.path, entry.name, entry.repository, entry.branch, entry.branch?.replace(/[-_]/g, ' '), match && taskTitle, match?.progressFile, match?.input];
    if (query && !terms.some(term => term?.toLowerCase().includes(query))) continue;
    const group = match ? 'Matches your todo' : entry.selectable ? 'Available' : canCreateBranch(entry) ? 'Needs a branch' : 'Unavailable';
    groups[group].push(entry);
  }
  function choose(path) {
    setSearch('');
    setExpanded(false);
    onChange(path);
  }
  return <div className="worktree-picker">
    <div className="worktree-search">
      <Search size={15} aria-hidden />
      <TextInput type="search" label="Search worktrees" placeholder="Search by branch, folder, task or file"
        disabled={locked} autoFocus={expanded} value={search} onChange={setSearch} onKeyDown={stopSubmit} />
    </div>
    <div className="worktree-list">
      {openTasks.length > 0 && <section>
        <h4>Open tasks</h4>
        {openTasks.map(({ path, repository, branch, label, selectable, choose }) => (
          <div className="worktree-row" key={path}>
            <button type="button" className="worktree-choice" disabled={locked || !selectable} onClick={choose}>
              <span className="worktree-title"><strong>{label}</strong><code>{repository}</code></span>
              <span className="worktree-detail">{branch}</span>
            </button>
            <PathLine path={path} disabled={locked} />
          </div>
        ))}
      </section>}
      {Object.entries(groups).map(([heading, entries]) => entries.length > 0 && <section key={heading}>
        <h4>{heading}</h4>
        {entries.map(entry => <WorktreeRow key={entry.path} entry={entry} match={byPath.get(entry.path)}
          taskTitle={taskTitle} selected={value === entry.path} choose={choose} disabled={locked} />)}
      </section>)}
      {!openTasks.length && Object.values(groups).every(entries => entries.length === 0) && <span role="status">No matching worktrees.</span>}
    </div>
    {selected && <Button variant="link" disabled={locked} onClick={() => { setSearch(''); setExpanded(false); }}>Keep current location</Button>}
  </div>;
}

export default function WorktreeCandidatePicker({ candidates, value, onChange, disabled = false, ...workflow }) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (typeof onChange !== 'function') throw new TypeError('onChange must be a function');
  if (typeof disabled !== 'boolean') throw new TypeError('disabled must be boolean');
  if (typeof value !== 'string' || (value && !value.startsWith('/'))) throw new TypeError('value must be empty or an absolute path');

  // New task has no workflow or todo to match, and only accepts already-selectable worktrees.
  if (workflow.matches === undefined) return <Select label="Existing worktree" value={value} onChange={onChange} disabled={disabled}>
    {candidates.map(entry => <option key={entry.path} value={entry.path} disabled={!entry.selectable}>
      {`${entry.name} · ${entry.repository} · ${entry.branch ?? 'detached'} · ${entry.uncommittedCount === null ? 'unreadable' : `${entry.uncommittedCount} uncommitted`}${entry.reason ? ` — ${entry.reason.message}` : ''}`}
    </option>)}
  </Select>;

  const { taskLocations, matches, taskTitle, creatingBranch, branchError, branchSuggestion, onCreateBranch } = workflow;
  if (!Array.isArray(taskLocations)) throw new TypeError('taskLocations must be an array');
  taskLocations.forEach((entry, index) => {
    const at = `taskLocations[${index}]`;
    if (typeof entry?.path !== 'string' || !entry.path.startsWith('/')) throw new TypeError(`${at}.path must be absolute`);
    for (const field of ['repository', 'branch', 'label']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new TypeError(`${at}.${field} must be nonempty text`);
    }
    if (typeof entry.selectable !== 'boolean') throw new TypeError(`${at}.selectable must be boolean`);
    if (typeof entry.choose !== 'function') throw new TypeError(`${at}.choose must be a function`);
  });
  if (!Array.isArray(matches)) throw new TypeError('matches must be an array');
  matches.forEach((match, index) => {
    if (typeof match?.path !== 'string' || !match.path.startsWith('/')) throw new TypeError(`matches[${index}].path must be absolute`);
    for (const field of ['progressFile', 'input']) {
      if (typeof match[field] !== 'string' || !match[field]) throw new TypeError(`matches[${index}].${field} is required`);
    }
  });
  if (typeof taskTitle !== 'string') throw new TypeError('taskTitle must be text');
  if (typeof creatingBranch !== 'boolean') throw new TypeError('creatingBranch must be boolean');
  if (branchError !== null && typeof branchError !== 'string') throw new TypeError('branchError must be text or null');
  if (typeof branchSuggestion !== 'string' || !branchSuggestion.trim()) throw new TypeError('branchSuggestion is required');
  if (typeof onCreateBranch !== 'function') throw new TypeError('onCreateBranch must be a function');
  return <WorkflowPicker candidates={candidates} value={value} onChange={onChange} disabled={disabled} {...workflow} />;
}
