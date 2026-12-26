import path from 'node:path';
import defaultFs from 'node:fs/promises';
import {
  composePrompt,
  isProgressFilePath,
  isProgressFileTemplate,
  validateRunInputField,
} from '../../shared/pipeline-definitions.mjs';
import { parsePhaseProgress } from './run-progress.js';

const MAX_FILES = 4000;
const MAX_DEPTH = 8;
const MAX_FILE_BYTES = 1_048_576;
const MAX_SUGGESTIONS = 50;

const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** The folder a Progress file template starts in, relative to the worktree. */
function templateRoot(template) {
  const prefix = template.slice(0, template.indexOf('{input}'));
  const slash = prefix.lastIndexOf('/');
  return slash === -1 ? '' : prefix.slice(0, slash);
}

/**
 * The input that turns a template into this path, or null. Every placeholder stands for the same
 * text, so the lengths alone say how long it is. A regular expression would backtrack over every
 * placeholder, and a template with many of them would hold up the whole backend.
 */
export function inputForPath(template, rel) {
  const pieces = template.split('{input}');
  const placeholders = pieces.length - 1;
  const inputLength = (rel.length - (template.length - placeholders * '{input}'.length)) / placeholders;
  if (!Number.isInteger(inputLength) || inputLength < 1) return null;
  const start = pieces[0].length;
  const input = rel.slice(start, start + inputLength);
  return pieces.join(input) === rel ? input : null;
}

async function listFiles({ worktreePath, realWorktree, rootRel, fs }) {
  const folder = rootRel === '' ? worktreePath : path.join(worktreePath, ...rootRel.split('/'));
  let realFolder;
  try {
    realFolder = await fs.realpath(folder);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    console.warn(`[worktree-suggestions] cannot resolve ${folder}: ${error?.message ?? String(error)}`);
    return [];
  }
  if (!inside(realWorktree, realFolder)) return [];

  const files = [];
  const pending = [{ folder, rel: rootRel, depth: 0 }];
  let scanned = 0;
  while (pending.length > 0 && files.length < MAX_FILES && scanned < MAX_FILES) {
    const current = pending.pop();
    let entries;
    try {
      entries = await fs.readdir(current.folder, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        console.warn(`[worktree-suggestions] cannot read ${current.folder}: ${error?.message ?? String(error)}`);
      }
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const rel = current.rel === '' ? entry.name : `${current.rel}/${entry.name}`;
      const absolute = path.join(current.folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || current.depth >= MAX_DEPTH) continue;
        pending.push({ folder: absolute, rel, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        files.push({ rel, absolute });
      }
    }
  }
  return files;
}

function progressView(markdown) {
  const parsed = parsePhaseProgress(markdown);
  if (!(parsed.phaseCount > 0)) return null;
  return {
    phaseCount: parsed.phaseCount,
    tasksDone: parsed.tasksDone,
    tasksTotal: parsed.tasksTotal,
    phase: parsed.phase ? {
      number: parsed.phase.number,
      position: parsed.phase.position,
      title: parsed.phase.title,
    } : null,
  };
}

/**
 * Find the newest Markdown file in a worktree that fits a saved workflow's Progress file.
 * Nothing is written; every path comes from this worktree and is checked again before reading.
 *
 * @returns {Promise<Array<{workflowId, workflowName, input, progressFile, modifiedAt, progress}>>}
 */
export async function findWorktreeProgressSuggestions({ worktreePath, workflows, fs = defaultFs } = {}) {
  if (typeof worktreePath !== 'string' || worktreePath === '' || !path.isAbsolute(worktreePath) || worktreePath.includes('\0')) {
    throw new TypeError('worktree-suggestions: worktreePath must be an absolute path');
  }
  if (!Array.isArray(workflows)) throw new TypeError('worktree-suggestions: workflows must be an array');
  if (!fs || typeof fs.realpath !== 'function' || typeof fs.readdir !== 'function' || typeof fs.stat !== 'function' || typeof fs.readFile !== 'function') {
    throw new TypeError('worktree-suggestions: fs must support realpath, readdir, stat and readFile');
  }

  let realWorktree;
  try {
    realWorktree = await fs.realpath(worktreePath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }

  const listings = new Map();
  const contents = new Map();
  const suggestions = [];

  const filesFrom = async rootRel => {
    if (!listings.has(rootRel)) listings.set(rootRel, await listFiles({ worktreePath, realWorktree, rootRel, fs }));
    return listings.get(rootRel);
  };
  const read = async file => {
    if (contents.has(file.rel)) return contents.get(file.rel);
    let value = null;
    let stat;
    try {
      stat = await fs.stat(file.absolute);
      if (stat.isFile() && stat.size <= MAX_FILE_BYTES) {
        const real = await fs.realpath(file.absolute);
        if (inside(realWorktree, real)) {
          const markdown = await fs.readFile(file.absolute, 'utf8');
          value = { modifiedAt: stat.mtime.toISOString(), progress: progressView(markdown) };
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        console.warn(`[worktree-suggestions] cannot read ${file.absolute}: ${error?.message ?? String(error)}`);
      }
    }
    contents.set(file.rel, value);
    return value;
  };

  for (const workflow of workflows) {
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
      throw new TypeError('worktree-suggestions: every workflow must be an object');
    }
    if (typeof workflow.id !== 'string' || workflow.id === '' || typeof workflow.name !== 'string') continue;
    const template = workflow.progressFile;
    if (typeof template !== 'string' || !template.includes('{input}') || !isProgressFileTemplate(template)) continue;
    for (const file of await filesFrom(templateRoot(template))) {
      const input = inputForPath(template, file.rel);
      if (input === null) continue;
      if (validateRunInputField(input, { mode: 'path' }) !== null) continue;
      const progressFile = composePrompt(template, input);
      if (progressFile !== file.rel || !isProgressFilePath(progressFile, 512)) continue;
      const found = await read(file);
      if (!found) continue;
      suggestions.push({
        workflowId: workflow.id,
        workflowName: workflow.name,
        input,
        progressFile,
        modifiedAt: found.modifiedAt,
        progress: found.progress,
      });
    }
  }

  // A file with phases is what a path workflow continues from. Ordinary Markdown that happens to
  // fit the template (a design note, a specification) comes after every phased todo.
  suggestions.sort((a, b) => Number(Boolean(b.progress?.phaseCount)) - Number(Boolean(a.progress?.phaseCount))
    || b.modifiedAt.localeCompare(a.modifiedAt)
    || a.workflowName.localeCompare(b.workflowName)
    || a.input.localeCompare(b.input)
    || a.workflowId.localeCompare(b.workflowId));
  return suggestions.slice(0, MAX_SUGGESTIONS);
}
