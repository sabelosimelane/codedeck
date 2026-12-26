import path from 'node:path';
import { composePrompt, isProgressFilePath, validateRunInputField } from '../../shared/pipeline-definitions.mjs';
import { isProgressFileInWorktree } from './run-progress.js';
import { inputForPath } from './worktree-suggestions.js';

export function validLookupInput(value) {
  if (validateRunInputField(value, { mode: 'path' }) || !value.trim() || /[\\\x80-\x9f\u2028\u2029]/.test(value)) return false;
  const relative = value.startsWith('/') ? value.slice(1) : value;
  return relative.split('/').every(piece => piece !== '' && piece !== '.' && piece !== '..');
}

function checkWorktree(entry, index) {
  const fail = field => { throw new Error(`Git worktree ${index} has invalid ${field}`); };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('record');
  if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || entry.path.includes('\0') || path.resolve(entry.path) !== entry.path) fail('path');
  if (typeof entry.head !== 'string' || !/^[a-f0-9]{40}$/.test(entry.head)) fail('head');
  if (entry.branch !== null && (typeof entry.branch !== 'string' || !entry.branch.trim())) fail('branch');
  if (typeof entry.missing !== 'boolean') fail('missing');
  if (Object.hasOwn(entry, 'locked') && entry.locked !== true) fail('locked');
}

// Absolute paths identify an exact file. Only relative input can also mean the part
// substituted for {input}. Never read a spec as a todo or look for its pair elsewhere.
function readingFor(template, relative, absolute) {
  const spec = /^docs\/specifications\/([^/]+)-spec\.md$/.exec(relative);
  const file = spec ? `docs/todos/${spec[1]}.md` : relative;
  const part = inputForPath(template, file);
  if ((absolute || spec) && part === null) return null;
  const input = part ?? relative;
  if (path.isAbsolute(input) || !validLookupInput(input)) return null;
  const progressFile = composePrompt(template, input);
  if (!isProgressFilePath(progressFile, 512) || (spec && !isProgressFilePath(relative, 512))) return null;
  return { progressFile, input, spec: spec ? relative : null };
}

/**
 * Look up one known file per checkout, without walking directories or reading contents.
 * A null result means an absolute path belonged to none of the registered checkouts.
 */
export async function worktreeMatches({ worktrees, template, input, fs }) {
  if (!Array.isArray(worktrees)) throw new Error('Git worktrees must be an array');
  worktrees.forEach(checkWorktree);
  const roots = [...new Set(worktrees.filter(tree => !tree.missing).map(tree => tree.path))];
  const absolute = path.isAbsolute(input);
  const root = absolute ? roots.filter(dir => input.startsWith(dir + path.sep)).sort((a, b) => b.length - a.length)[0] : null;
  if (absolute && !root) return null;
  const reading = readingFor(template, absolute ? path.relative(root, input) : input, absolute);
  if (!reading) return [];

  const matches = [];
  for (const worktreePath of absolute ? [root] : roots) {
    const present = progressFile => isProgressFileInWorktree({ worktreePath, progressFile, fs });
    if (reading.spec && !(await present(reading.spec))) continue;
    if (await present(reading.progressFile)) {
      matches.push({ path: worktreePath, progressFile: reading.progressFile, input: reading.input });
    }
  }
  return matches;
}
