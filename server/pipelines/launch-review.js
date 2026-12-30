import path from 'node:path';
import { runGit } from './run-worktree.js';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { discoverDependencies, readContract } from './dependency-discovery.js';
import { extractRequirements } from './quality-requirements.js';
import { bindRequest, withObligations } from './adaptive-launch.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeText = (value, max) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !/[\x00-\x1f]/.test(value) && redactReviewText(value) === value;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function choiceErrors(choices, launching) {
  const errors = [];
  const add = (field, message) => errors.push({field:'preflight'+field, message});
  if (!record(choices)) return [{field:'preflight',message:'Expected dependency decisions'}];
  const keys = launching ? ['digest','decisions','additions'] : ['decisions','additions'];
  if (Object.keys(choices).some(k => !keys.includes(k))) add('', 'Unknown preflight field');
  if (launching && (typeof choices.digest !== 'string' || !/^[a-f0-9]{64}$/.test(choices.digest)))
    add('.digest','Expected a reviewed dependency digest');
  const {decisions, additions} = choices;
  if (!Array.isArray(additions) || additions.length > 100 ||
      additions.some(item => !safeText(item,500)) || new Set(additions).size !== additions.length)
    add('.additions','Use up to 100 distinct dependency names of 1–500 characters');
  if (!Array.isArray(decisions) || decisions.length > 500) add('.decisions','Expected up to 500 decisions');
  else {
    const ids = new Set();
    decisions.forEach((d,i) => {
      const prefix = '.decisions.'+i;
      if (!record(d) || Object.keys(d).some(k => !['id','action','reason','value'].includes(k))) {
        add(prefix,'Expected a dependency decision');
        return;
      }
      if (!safeText(d.id,128) || ids.has(d.id)) add(prefix+'.id','Expected a unique dependency ID');
      ids.add(d.id);
      if (!['provide','replace','narrow','defer'].includes(d.action)) add(prefix+'.action','Choose a dependency action');
      for (const key of ['reason','value']) if (!safeText(d[key],1000)) add(prefix+'.'+key,'Use 1–1000 characters on one line');
    });
  }
  return errors;
}

export async function reviewLaunch(options) {
  const {choices, identity, lineage, adaptive} = options;
  const bound = adaptive ? await bindRequest({...adaptive, input:options.input, roots:options.roots, host:options.host, fs:options.fs}) : null;
  const {dependencies,sources} = await discoverDependencies(options);
  const extracted = await extractRequirements(options);
  const { requirements, coverage } = bound ? withObligations(extracted, bound.reviewed.obligations, bound.reviewed) : extracted;
  for (const label of choices.additions) {
    dependencies.push({id:hash(['owner',label]),label,source:'owner',critical:true,available:false,
      reason:'Owner identified a dependency',check:'Verify '+label});
  }
  const decisions = [...choices.decisions].sort((a,b) => a.id.localeCompare(b.id));
  const resolved = new Set();
  for (const d of decisions) {
    const dependency = dependencies.find(item => item.id === d.id);
    if (!dependency) throw Object.assign(new Error('Dependency changed. Refresh the preview.'),{status:409});
    if (d.action === 'provide') {
      sources.push(await readContract({...options,path:d.value}));
      dependency.available = true;
      dependency.reason = 'Owner supplied local evidence. Verify compatibility during Test.';
    }
    resolved.add(d.id);
  }
  const pendingCount = dependencies.filter(d => d.critical && !d.available && !resolved.has(d.id)).length;
  const reviewed = {
    version:1,
    identity,
    request:equivalentRequest(options.input),
    sources,
    requirements,
    coverage,
    dependencies,
    decisions,
    ...(bound && {adaptive:bound.reviewed}),
  };
  // Lineage is provenance kept with the snapshot, not reviewed content: a new task gains it
  // between the source and destination inspections, so it stays out of the digest.
  // So do the items of attached files: only a start can read them, and the digest covers their bytes.
  const body = { ...reviewed, ...(bound && withObligations(extracted, bound.pinned, bound.reviewed)), ...(lineage && { lineage }) };
  return {digest:hash(reviewed),body,pendingCount,...(bound && {obligations:bound.pinned})};
}

function equivalentRequest(input) {
  return {digest:hash(input),text:redactReviewText(input)};
}

// Identify local edits without opening arbitrary working files or persisting their names.
export async function sourceIdentity(root, execFile, fs) {
  const git = async (...args) => (await runGit(execFile, ['--no-optional-locks', '-C', root, ...args])).stdout;
  const head = (await git('rev-parse', 'HEAD')).trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) throw new Error('Invalid checkout revision');
  const status = await git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  const entries = status.split('\0').filter(Boolean);
  if (entries.length > 5000) throw new Error('Too many changes to inspect');
  const changes = [];
  for (const entry of entries) {
    const file = entry.slice(3);
    if (!file || path.isAbsolute(file) || file.split('/').includes('..')) throw new Error('Invalid checkout path');
    if (entry[1] === 'D' || entry.startsWith('D ')) continue;
    const {size, mtimeMs} = await fs.lstat(path.join(root,file));
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(mtimeMs)) throw new Error('Invalid checkout metadata');
    changes.push([size,mtimeMs]);
  }
  return {head, changes: hash([status,changes])};
}
