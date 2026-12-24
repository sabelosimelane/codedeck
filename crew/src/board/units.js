/** The units of a round: the unticked tasks of the plan's current phase, or the brief (Spec §9.2). */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { absolute, text } from '../guard.js';

const EVERYTHING = 'Everything the brief asks for';
const PHASE = /^## (Phase \d+\b.*?)\s*$/;
const TASK = /^\s*[-*] \[([ xX])\] (.*)$/;
const NOTES_FOLDER = /\.codedeck\/runs\/[A-Za-z0-9_-]+\//g;
const MARKDOWN_NAME = /[^\s`'"()<>[\]{},;:*]+\.md\b/g;

export const digestOf = value => createHash('sha256').update(value).digest('hex');

export const briefUnit = () => ({ id: 'B1', text: EVERYTHING, line: null, digest: digestOf(EVERYTHING) });

/** The `## Phase` sections of a plan with their tasks; fenced examples are not read. */
function phases(source) {
  const found = [];
  let phase = null;
  let task = null;
  let fenced = false;
  source.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (/^\s*```/.test(line)) { fenced = !fenced; task = null; return; }
    if (fenced) return;
    if (/^#{1,2} /.test(line)) {
      const heading = PHASE.exec(line)?.[1];
      phase = heading ? { heading, tasks: [] } : null;
      if (phase) found.push(phase);
      task = null;
      return;
    }
    const match = phase && TASK.exec(line);
    if (match) {
      task = { open: match[1] === ' ', text: match[2].trim(), line: index + 1 };
      phase.tasks.push(task);
    } else if (task && /^\s+\S/.test(line) && !/^\s*([-*+]|\d+\.) /.test(line)) {
      task.text = `${task.text} ${line.trim()}`;
    } else task = null;
  });
  return found;
}

/**
 * The plan with the tasks of one phase that have these digests ticked. A tick is found by the task's
 * digest, so doing it again changes nothing.
 */
export function tickTasks(source, { heading, digests }) {
  text(heading, 'tickTasks: heading');
  const lines = source.split('\n');
  for (const phase of phases(source).filter(one => one.heading === heading)) {
    for (const task of phase.tasks) {
      if (task.open && digests.includes(digestOf(task.text))) lines[task.line - 1] = lines[task.line - 1].replace('[ ]', '[x]');
    }
  }
  return lines.join('\n');
}

/** The file a name leads to, when it is a regular file inside the worktree; its relative path. */
function inside(root, name) {
  let file;
  try {
    file = realpathSync(path.resolve(root, name));
    if (!statSync(file).isFile()) return null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) return null;
    throw error;
  }
  const relative = path.relative(root, file);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative;
}

function currentPhase(root, relative) {
  const all = phases(readFileSync(path.join(root, relative), 'utf8'));
  const at = all.findIndex(phase => phase.tasks.some(task => task.open));
  if (at < 0) return null;
  const units = all[at].tasks.filter(task => task.open).map((task, index) => {
    if (task.text === '' || task.text.length > 2000) throw new Error(`${relative}:${task.line} is a task that is empty or over 2000 characters`);
    return { id: `T${index + 1}`, text: task.text, line: task.line, digest: digestOf(task.text) };
  });
  return { source: relative, heading: all[at].heading, later: all.slice(at + 1).map(phase => phase.heading), units };
}

export function readUnits({ brief, worktree }) {
  text(brief, 'readUnits: brief');
  const root = realpathSync(absolute(worktree, 'readUnits: worktree'));
  const named = brief.match(MARKDOWN_NAME) ?? [];
  const notes = (brief.match(NOTES_FOLDER) ?? []).map(folder => `${folder}plan.md`);
  for (const name of [...named, ...notes]) {
    const relative = inside(root, name);
    const found = relative && currentPhase(root, relative);
    if (found) return found;
  }
  return { source: null, heading: null, later: [], units: [briefUnit()] };
}
