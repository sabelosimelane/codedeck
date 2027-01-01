/** The units of a round: the unticked tasks of the plan's current phase, or the brief (Spec §9.2). */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand, isObject, text } from '../guard.js';

const EVERYTHING = 'Everything the brief asks for';
const PHASE = /^## (Phase \d+\b.*?)\s*$/;
const TASK = /^\s*[-*] \[([ xX])\] (.*)$/;
const NOTES_FOLDER = /\.codedeck\/runs\/[A-Za-z0-9_-]+\//g;
const MARKDOWN_NAME = /[^\s`'"()<>[\]{},;:*]+\.md\b/g;

const OBLIGATIONS_LINE = /\bOBLIGATIONS (\S+) sha256=([0-9A-Za-z]*)/g;
const OBLIGATIONS_FILE = /^\.codedeck\/runs\/[A-Za-z0-9_-]+\/obligations\.json$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const INTENTS = ['deliver', 'diagnose'];

/** Keep the v1 shape intact for saved runs. Only the launcher selects the v2 rules. */
export function checkedAdaptive(policy, caller) {
  if (policy === null) return null;
  demand(isObject(policy) && Object.hasOwn(policy, 'intent') && INTENTS.includes(policy.intent),
    `${caller}: adaptive must be null or have intent deliver or diagnose`);
  for (const key of Object.keys(policy)) {
    if (key === 'intent') continue;
    demand(key === 'autoEval' || key === 'barrier', `${caller}: unexpected adaptive field`);
    demand(typeof policy[key] === 'boolean', `${caller}: adaptive.${key} must be a boolean`);
  }
  return Object.freeze({ ...policy });
}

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

const phasesOf = (root, relative) => phases(readFileSync(path.join(root, relative), 'utf8'));

const numberOf = heading => Number(/^Phase (\d+)/.exec(heading)[1]);

/** The first open phase, among those with the numbers `only` when the request named them. */
function currentPhase(root, relative, only = null) {
  const all = phasesOf(root, relative);
  const at = all.findIndex(phase => (only === null || only.includes(numberOf(phase.heading))) && phase.tasks.some(task => task.open));
  if (at < 0) return null;
  const units = all[at].tasks.filter(task => task.open).map((task, index) => {
    if (task.text === '' || task.text.length > 2000) throw new Error(`${relative}:${task.line} is a task that is empty or over 2000 characters`);
    return { id: `T${index + 1}`, text: task.text, line: task.line, digest: digestOf(task.text) };
  });
  return { source: relative, heading: all[at].heading, later: all.slice(at + 1).map(phase => phase.heading), units };
}

const phaseNumber = value => Number.isSafeInteger(value) && value >= 0;
const wholeFrom1 = value => Number.isSafeInteger(value) && value >= 1;
const textUpTo = most => value => typeof value === 'string' && value.trim() !== '' && value.length <= most && !value.includes('\0');
const SOURCE = {
  path: ['must be text of 1 to 1000 characters', textUpTo(1000)],
  digest: ['must be a SHA-256', value => typeof value === 'string' && SHA256.test(value)],
  line: ['must be a whole number of at least 1', wholeFrom1],
  section: ['must be text of 1 to 1000 characters or null', value => value === null || textUpTo(1000)(value)],
};
const OBLIGATION = {
  id: ['must be text of 1 to 200 characters', textUpTo(200)],
  source: ['must be an object', isObject],
  occurrence: ['must be a whole number of at least 1', wholeFrom1],
  text: ['must be text of 1 to 1000 characters', textUpTo(1000)],
  phase: ['must be a whole number or null', value => value === null || phaseNumber(value)],
};
const OBLIGATIONS = {
  version: ['must be 1', value => value === 1],
  intent: [`must be ${INTENTS.join(' or ')}`, value => INTENTS.includes(value)],
  progressFile: ['must be text or null', value => value === null || textUpTo(1000)(value)],
  obligations: ['must be a list with at least one', value => Array.isArray(value) && value.length > 0],
};
/** Only in the file of a request that named the phases of the todo it is limited to. */
const PHASES = {
  phases: ['must be rising phase numbers', value => Array.isArray(value) && value.length > 0
    && value.every((number, index) => phaseNumber(number) && (index === 0 || number > value[index - 1]))],
};

/** Every field of `rules` is there and right, and no other is. The message names the field, never its value. */
function checkFields(value, rules, file, at = '') {
  for (const key of Object.keys(value)) demand(Object.hasOwn(rules, key), `${file}: ${at}${key} is not a field of version 1`);
  for (const [key, [what, test]] of Object.entries(rules)) demand(Object.hasOwn(value, key) && test(value[key]), `${file}: ${at}${key} ${what}`);
}

/** The OBLIGATIONS line of a brief, or null: two briefs with the same line are about the same request. */
export function obligationsLine(brief) {
  const lines = new Set([...brief.matchAll(OBLIGATIONS_LINE)].map(match => match[0]));
  demand(lines.size <= 1, 'the brief has more than one OBLIGATIONS line, and they differ');
  return [...lines][0] ?? null;
}

/** What the owner asked for, from the file the brief's OBLIGATIONS line pins by its SHA-256. */
export function readObligations(root, brief) {
  const lines = new Map([...brief.matchAll(OBLIGATIONS_LINE)].map(match => [match[0], match]));
  demand(lines.size > 0, 'the brief has no OBLIGATIONS line, which an adaptive round needs');
  demand(lines.size === 1, 'the brief has more than one OBLIGATIONS line, and they differ');
  const [[, name, wanted]] = lines.values();
  const file = inside(root, name);
  demand(file !== null && OBLIGATIONS_FILE.test(file.split(path.sep).join('/')),
    'the OBLIGATIONS line must name the file .codedeck/runs/<run>/obligations.json of this worktree');
  const bytes = readFileSync(path.join(root, file));
  demand(SHA256.test(wanted) && digestOf(bytes) === wanted, `${file} does not have the sha256 its OBLIGATIONS line gives`);
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new TypeError(`${file} must be JSON`);
  }
  demand(isObject(value), `${file} must be a JSON object`);
  checkFields(value, {
    ...OBLIGATIONS,
    ...(Object.hasOwn(value, 'phases') && PHASES),
    ...(Object.hasOwn(value, 'decisions') && { decisions: ['must be owner-v1', entry => entry === 'owner-v1'] }),
  }, file);
  const ids = new Set();
  value.obligations.forEach((one, index) => {
    const at = `obligations[${index}]`;
    demand(isObject(one), `${file}: ${at} must be an object`);
    checkFields(one, OBLIGATION, file, `${at}.`);
    checkFields(one.source, SOURCE, file, `${at}.source.`);
    demand(!ids.has(one.id), `${file}: ${at}.id is used twice`);
    ids.add(one.id);
  });
  const progressFile = value.progressFile === null ? null : inside(root, value.progressFile);
  demand(value.progressFile === null || progressFile !== null, `${file}: progressFile must be a file in this worktree`);
  return { ...value, progressFile };
}

const everything = () => ({ source: null, heading: null, later: [], units: [briefUnit()] });

/**
 * The first open phase of the pinned progress file, or one unit per obligation. Other files the
 * brief names are only reading matter. Nothing is ticked for a diagnosis, which changes no file, so
 * it is given its obligations and no phase. With every phase ticked, or every one the request named,
 * what follows is a repair.
 */
function adaptiveUnits(root, brief) {
  const { intent, progressFile, phases: only = null, obligations, decisions } = readObligations(root, brief);
  const capability = decisions === undefined ? {} : { decisions };
  if (intent === 'deliver' && progressFile !== null && phasesOf(root, progressFile).length > 0) {
    return { ...(currentPhase(root, progressFile, only) ?? everything()), intent, ...capability };
  }
  const units = obligations.map((one, index) => {
    const told = `${one.id}: ${one.text}`;
    return { id: `T${index + 1}`, text: told, line: null, digest: digestOf(told) };
  });
  return { source: null, heading: null, later: [], units, intent, ...capability };
}

export function readUnits({ brief, worktree, adaptive = false }) {
  text(brief, 'readUnits: brief');
  demand(typeof adaptive === 'boolean', 'readUnits: adaptive must be a boolean');
  const root = realpathSync(absolute(worktree, 'readUnits: worktree'));
  if (adaptive) return adaptiveUnits(root, brief);
  const named = brief.match(MARKDOWN_NAME) ?? [];
  const notes = (brief.match(NOTES_FOLDER) ?? []).map(folder => `${folder}plan.md`);
  for (const name of [...named, ...notes]) {
    const relative = inside(root, name);
    const found = relative && currentPhase(root, relative);
    if (found) return found;
  }
  return everything();
}
