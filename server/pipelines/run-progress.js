import path from 'node:path';
import defaultFs from 'node:fs/promises';
import { composePrompt, isProgressFilePath } from '../../shared/pipeline-definitions.mjs';
import { NOTES_DIR } from './run-notes.js';
import { repairFindings } from './repair-evidence.js';

const LIMIT = 1_048_576;

export function resolveRunProgressFile({ definitionProgressFile, workflowProgressFile, input, notesDir }) {
  if (definitionProgressFile !== null && typeof definitionProgressFile !== 'string') throw new TypeError('definitionProgressFile must be null or a string');
  if (workflowProgressFile !== null && typeof workflowProgressFile !== 'string') throw new TypeError('workflowProgressFile must be null or a string');
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  if (notesDir !== null && (typeof notesDir !== 'string' || !NOTES_DIR.test(notesDir))) throw new TypeError('notesDir must be null or a run notes path');
  if (definitionProgressFile !== null) return { file: definitionProgressFile, optional: false };
  if (workflowProgressFile === null) return notesDir === null ? null : { file: `${notesDir}/plan.md`, optional: true };
  const composed = composePrompt(workflowProgressFile, input);
  return isProgressFilePath(composed, 512) ? { file: composed, optional: false } : null;
}

/**
 * Where a run's phases are read. An adaptive run is held to the file pinned at its launch: the
 * plan.md in its notes is its member's own working plan, and a later change of the workflow is not its.
 */
function progressSourceOf(run, workflowProgressFile) {
  const { adaptive, progressFile = null, notesDir = null } = run.definition ?? {};
  if (adaptive && progressFile === null) return null;
  return resolveRunProgressFile({ definitionProgressFile: progressFile, workflowProgressFile, input: run.input, notesDir });
}

export function parsePhaseBreakdown(markdown) {
  if (typeof markdown !== 'string') throw new TypeError('markdown must be a string');
  const phases = [];
  let current = null;
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^(?:```|~~~)/)?.[0] ?? null;
    if (marker) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^#{1,2}[ \t]/.test(line)) current = null;
    const heading = line.match(/^##[ \t]+Phase[ \t]+(\d+)(?:[ \t]*[:.\-–—][ \t]*(.*))?[ \t]*#*[ \t]*$/i);
    if (heading) {
      current = { number: Number(heading[1]), title: (heading[2] ?? '').trim().replace(/#+$/, '').trim().slice(0, 120), done: 0, total: 0 };
      phases.push(current);
      continue;
    }
    const task = current && line.match(/^\s*[-*+]\s+\[( |x|X)\]\s/);
    if (task) {
      current.total += 1;
      if (task[1].toLowerCase() === 'x') current.done += 1;
    }
  }
  return phases;
}

/** The names of the last step whose COMPLETE the run engine checks against every phase of the progress file. */
export const CLOSING_TEST_STEP_NAMES = Object.freeze(['Test', 'Review & Test']);

export function isVerificationStep(definition, step) {
  return definition.closureCapability === 'delivery-v1'
    ? step.testCapability === 'test-v1'
    : CLOSING_TEST_STEP_NAMES.includes(step.name);
}

/**
 * Whether a step checks the work rather than plans or builds it: a review or a verification step.
 * Such a step never waits for the owner. CodeDeck answers what it asks (run-engine.js), and what no
 * agent can check is listed for the owner after the run (closure-decision.js).
 */
export function checksAlone(definition, step) {
  return step.kind === 'node' && (Boolean(step.reviewCapability) || isVerificationStep(definition, step));
}

/**
 * Whether a run of this definition can only finish on a progress file that already has its phases
 * when it starts: its last step is a closing Test that loops back, and no step but Setup runs before
 * that loop, so nothing in the run is asked to write the phases.
 */
export function closingStepNeedsPhases(definition) {
  if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) throw new TypeError('closingStepNeedsPhases: definition must be an object');
  if (definition.progressFile !== null && typeof definition.progressFile !== 'string') throw new TypeError('closingStepNeedsPhases: progressFile must be null or a string');
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) throw new TypeError('closingStepNeedsPhases: steps must be a non-empty array');
  if (definition.progressFile === null) return false;
  const last = definition.steps.at(-1);
  if (!isVerificationStep(definition, last) || last.repeat?.mode !== 'loop_back') return false;
  if (!Number.isInteger(last.repeat.toStepIndex) || last.repeat.toStepIndex < 0 || last.repeat.toStepIndex >= definition.steps.length - 1) {
    throw new TypeError(`closingStepNeedsPhases: ${last.name} loops back to step ${last.repeat.toStepIndex}, which is not an earlier step`);
  }
  return definition.steps.slice(0, last.repeat.toStepIndex).every(step => step.kind === 'setup');
}

/** The phases an adaptive run is limited to, by the request it pinned; every phase for any other run. */
function phasesOfRun(run, phases) {
  const named = run.definition?.adaptive?.phases;
  return named === undefined ? phases : phases.filter(phase => named.includes(phase.number));
}

/** A reading of the whole file, as this run counts it. */
function progressOfRun(run, progress) {
  if (run.definition.adaptive?.phases === undefined || progress.phases === null) return progress;
  const counted = progressOf(phasesOfRun(run, progress.phases).map(({ number, title, tasksDone, tasksTotal }) => ({ number, title, done: tasksDone, total: tasksTotal })));
  const status = counted.phase ? 'in_progress' : counted.phaseCount ? 'all_done' : 'no_phases';
  return { ...progress, ...counted, status, ...(status === 'no_phases' && { phaseCount: null, phases: null }) };
}

export const parsePhaseProgress = markdown => progressOf(parsePhaseBreakdown(markdown));

function progressOf(phases) {
  const breakdown = phases.map((phase, index) => ({ number: phase.number, position: index + 1, title: phase.title, tasksDone: phase.done, tasksTotal: phase.total }));
  const index = phases.findIndex(phase => phase.done < phase.total);
  const current = index === -1 ? null : phases[index];
  // number is the todo's own heading; position is where that phase sits in this todo (1-based).
  return { phaseCount: phases.length, phases: breakdown, phase: current ? breakdown[index] : null,
    tasksDone: phases.reduce((sum, phase) => sum + phase.done, 0),
    tasksTotal: phases.reduce((sum, phase) => sum + phase.total, 0) };
}

/**
 * What a loop's progress guard and phase budget read from a run's progress: the task totals
 * and the current phase ({ position, number, title }, or null once every task is ticked), or
 * null when the plan is missing, unreadable or has no phases.
 */
export function loopProgressCount(progress) {
  if (progress === null || !(progress.phaseCount > 0) || !['in_progress', 'all_done'].includes(progress.status)) return null;
  const phase = progress.status === 'all_done' ? null
    : { position: progress.phase.position, number: progress.phase.number, title: progress.phase.title };
  return { tasksDone: progress.tasksDone, tasksTotal: progress.tasksTotal, phase };
}

const inside = (root, target) => target !== root && !path.relative(root, target).startsWith('..' + path.sep) && path.relative(root, target) !== '..' && !path.isAbsolute(path.relative(root, target));

export async function inspectProgressFile({ worktreePath, progressFile, fs = defaultFs } = {}) {
  if (typeof worktreePath !== 'string' || !worktreePath || !path.isAbsolute(worktreePath)) throw new TypeError('worktreePath must be a non-empty absolute path');
  if (typeof progressFile !== 'string' || !progressFile) throw new TypeError('progressFile must be a non-empty string');
  if (!fs || typeof fs.stat !== 'function' || typeof fs.realpath !== 'function') throw new TypeError('fs must support stat and realpath');
  const target = path.resolve(worktreePath, progressFile);
  if (!inside(worktreePath, target)) return 'outside worktree';
  try {
    const [realRoot, realTarget] = await Promise.all([fs.realpath(worktreePath), fs.realpath(target)]);
    if (!inside(realRoot, realTarget)) return 'outside worktree real path';
    return (await fs.stat(target)).isFile() ? 'present' : 'not a regular file';
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
    throw error;
  }
}

export async function isProgressFileInWorktree(options) {
  return (await inspectProgressFile(options)) === 'present';
}

export function createRunProgressReader({ fs = defaultFs } = {}) {
  if (!fs || typeof fs.stat !== 'function' || typeof fs.realpath !== 'function' || typeof fs.open !== 'function') throw new TypeError('fs must support stat, realpath and open');
  const cache = new Map();
  const reasons = new Map();
  const result = (file, status, parsed = null) => ({ file, status, phaseCount: status === 'in_progress' || status === 'all_done' ? parsed.phaseCount : null, phases: status === 'in_progress' || status === 'all_done' ? parsed.phases : null, phase: status === 'in_progress' ? parsed.phase : null,
    tasksDone: parsed?.tasksDone ?? null, tasksTotal: parsed?.tasksTotal ?? null });
  const unreadable = (file, key, reason) => {
    if (reasons.get(key) !== reason) console.warn(`[pipeline-progress] ${reason} path=${key}`);
    reasons.set(key, reason);
    return result(file, 'unreadable');
  };
  return {
    async worktreeExists(worktreePath) {
      if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath)) throw new TypeError('worktreePath must be an absolute path');
      try { return (await fs.stat(worktreePath)).isDirectory(); }
      catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
        throw error;
      }
    },
    async read({ worktreePath, progressFile }) {
      if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath)) throw new TypeError('worktreePath must be a non-empty absolute path');
      if (typeof progressFile !== 'string' || progressFile.length === 0) throw new TypeError('progressFile must be a non-empty string');
      const target = path.resolve(worktreePath, progressFile);
      try {
        const presence = await inspectProgressFile({ worktreePath, progressFile, fs });
        if (presence === 'missing') return result(progressFile, 'missing');
        if (presence !== 'present') return unreadable(progressFile, target, presence);
        const stat = await fs.stat(target);
        if (stat.size > LIMIT) return unreadable(progressFile, target, 'file exceeds 1 MiB');
        const cached = cache.get(target);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return result(progressFile, cached.parsed.phase ? 'in_progress' : cached.parsed.phaseCount ? 'all_done' : 'no_phases', cached.parsed);
        const handle = await fs.open(target, 'r');
        let markdown;
        try {
          const buffer = Buffer.alloc(stat.size);
          const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
          markdown = buffer.subarray(0, bytesRead).toString('utf8');
        } finally {
          await handle.close();
        }
        const parsed = parsePhaseProgress(markdown);
        cache.delete(target);
        cache.set(target, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
        if (cache.size > 200) cache.delete(cache.keys().next().value);
        reasons.delete(target);
        return result(progressFile, parsed.phase ? 'in_progress' : parsed.phaseCount ? 'all_done' : 'no_phases', parsed);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return result(progressFile, 'missing');
        return unreadable(progressFile, target, error?.code ?? 'read error');
      }
    },
  };
}

/**
 * A progress reader that answers a repeated question from its last answer while that answer is
 * younger than `ttlMs`, and lets concurrent askers share one read. For a remote host, where every
 * stat, realpath and read is an SSH round trip and several views poll every two seconds. A failed
 * read is never kept.
 */
export function createCachedProgressReader(reader, { ttlMs, now = Date.now } = {}) {
  if (!reader || typeof reader.read !== 'function' || typeof reader.worktreeExists !== 'function') throw new TypeError('reader must support read and worktreeExists');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('ttlMs must be a positive number');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  const answers = new Map();
  const ask = (key, load) => {
    const kept = answers.get(key);
    if (kept && now() - kept.at < ttlMs) return kept.promise;
    const promise = load();
    const entry = { at: now(), promise };
    answers.set(key, entry);
    promise.catch(() => { if (answers.get(key) === entry) answers.delete(key); });
    if (answers.size > 200) answers.delete(answers.keys().next().value);
    return promise;
  };
  return {
    worktreeExists: worktreePath => ask(`exists\0${worktreePath}`, () => reader.worktreeExists(worktreePath)),
    read: ({ worktreePath, progressFile }) => ask(`read\0${worktreePath}\0${progressFile}`, () => reader.read({ worktreePath, progressFile })),
  };
}

const SUITE_FORM = 'SUITE <repository> | <full-suite command> | exit <code>';

// One line per changed repository: SUITE <repository> | <command> | exit <code>. Pipes inside
// the command are kept verbatim. CodeDeck reads the worktree's revision itself (the source
// fingerprint), so the line carries none; a line with a trailing hash is the old form and is
// refused with the form to use.
export function parseSuiteLines(noteContent) {
  if (typeof noteContent !== 'string') throw new TypeError('suite lines: note content must be a string');
  return noteContent.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('SUITE '))
    .map(line => {
      const fields = line.slice('SUITE '.length).split('|').map(field => field.trim());
      const repository = fields.shift();
      if (!repository) throw new Error(`SUITE line requires a repository: ${SUITE_FORM}`);
      const last = fields.pop();
      const exit = /^exit (\d+)$/.exec(last ?? '');
      if (!exit && /^exit \d+$/.test(fields.at(-1) ?? '')) {
        throw new Error(`SUITE line for ${repository} must end with "| exit <code>" and carry no commit hash: ${SUITE_FORM}`);
      }
      const exitCode = exit ? Number(exit[1]) : NaN;
      if (!Number.isSafeInteger(exitCode) || exitCode > 255) throw new Error(`SUITE line for ${repository} requires an exit code from 0 to 255 as its last field: ${SUITE_FORM}`);
      const command = fields.join(' | ');
      if (!command) throw new Error(`SUITE line for ${repository} requires a command: ${SUITE_FORM}`);
      return { repository, command, exitCode };
    });
}

// Gate the closing Test decision of a Feature Build from Spec: only a fresh successful
// final verification with the required scope and suite evidence finishes the run. Every
// negative case names the specific missing or failed check. `kind` says who can fix it:
// 'form' is how the note is written (the agent is told and may correct it), 'substance'
// is what the work shows (an open task, a failed probe or suite), which ends the decision.
export function inspectClosingEvidence({ note, attempt, progress, suites, repos }) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('closing evidence: attempt must be a positive integer');
  if (!Array.isArray(suites) || !suites.every(item => item && typeof item === 'object')) throw new TypeError('closing evidence: suites must be an array');
  // Set by the engine for a suite proved to fail the same way on its base; the owner settles that check.
  if (suites.some(item => item.knownFailure !== undefined && typeof item.knownFailure !== 'boolean')) throw new TypeError('closing evidence: suites[].knownFailure must be a boolean');
  if (!Array.isArray(repos) || !repos.every(item => item && typeof item === 'object' && typeof item.repository === 'string')) {
    throw new TypeError('closing evidence: repos must be an array of { repository }');
  }
  if (progress !== null && (typeof progress !== 'object' || Array.isArray(progress))) throw new TypeError('closing evidence: progress must be null or an object');
  const form = missing => ({ ok: false, kind: 'form', missing });
  const substance = missing => ({ ok: false, kind: 'substance', missing });
  if (progress !== null) {
    if (progress.status === 'in_progress') {
      return substance(`Closing Test decision leaves an open task (${progress.tasksDone}/${progress.tasksTotal} in ${progress.file}); tick every task before closing`);
    }
    if (progress.status !== 'all_done' || !Number.isSafeInteger(progress.tasksTotal) || progress.tasksTotal <= 0 || progress.tasksDone !== progress.tasksTotal) {
      return substance(`Closing Test decision cannot read the required progress file (${progress.status}: ${progress.file}); restore the todo before closing`);
    }
  }
  if (!note || note.status !== 'written' || note.attempt !== attempt) {
    return form(`Closing Test decision needs an updated verification note for this attempt (attempt ${attempt}); record the outcome before closing`);
  }
  if (!note.content?.trim()) {
    return form('Closing Test decision needs a verification note that describes the outcome');
  }
  const failed = repairFindings(note.content, attempt).map(line => line.split('|')[0].trim());
  if (failed.length > 0) {
    return substance(`Closing Test decision still reports a failed probe (${[...new Set(failed)].join(', ')}); repair it and rerun before closing`);
  }
  const verdicts = note.content.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('VERDICT '));
  if (verdicts.length !== 1 || verdicts[0] !== `VERDICT ${attempt} PASS`) {
    return form(`Closing Test decision needs a passing verdict for attempt ${attempt} (VERDICT ${attempt} PASS)`);
  }
  for (const repo of repos) {
    const suite = suites.filter(item => item.repository === repo.repository).at(-1);
    if (!suite) {
      return form(`Closing Test decision is missing a final suite for ${repo.repository}; run the suite and record a line ${SUITE_FORM.replace('<repository>', repo.repository)} before closing`);
    }
    if (suite.exitCode !== 0 && suite.knownFailure !== true) {
      return substance(`Closing Test decision reports a failed suite for ${repo.repository} (${suite.command} exit ${suite.exitCode}); fix it and rerun before closing`);
    }
  }
  return { ok: true };
}

export async function readRunProgress({ run, workflowProgressFile, progressReader }) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) throw new TypeError('run must be an object');
  if (!run.definition || typeof run.definition !== 'object') throw new TypeError('run.definition must be an object');
  if (typeof run.definition.progressFile !== 'string' && run.definition.progressFile !== null) throw new TypeError('run.definition.progressFile must be null or a string');
  if (typeof run.definition.notesDir !== 'string' && run.definition.notesDir !== null) throw new TypeError('run.definition.notesDir must be null or a string');
  if (typeof run.input !== 'string') throw new TypeError('run.input must be a string');
  if (typeof run.worktreePath !== 'string' || !path.isAbsolute(run.worktreePath)) throw new TypeError('run.worktreePath must be an absolute path');
  if (typeof run.worktreeState !== 'string') throw new TypeError('run.worktreeState must be a string');
  if (workflowProgressFile !== null && typeof workflowProgressFile !== 'string') throw new TypeError('workflowProgressFile must be null or a string');
  if (!progressReader || typeof progressReader.read !== 'function') throw new TypeError('progressReader.read must be a function');
  if (typeof progressReader.worktreeExists !== 'function') throw new TypeError('progressReader.worktreeExists must be a function');
  const source = progressSourceOf(run, workflowProgressFile);
  if (source === null || !['present', 'external', 'removal_blocked'].includes(run.worktreeState)) return null;
  const exists = await progressReader.worktreeExists(run.worktreePath);
  if (typeof exists !== 'boolean') throw new TypeError('progressReader.worktreeExists must return a boolean');
  if (!exists) return null;
  const progress = await progressReader.read({ worktreePath: run.worktreePath, progressFile: source.file });
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) throw new TypeError('progressReader result must be an object');
  if (typeof progress.file !== 'string') throw new TypeError('progressReader result.file must be a string');
  if (typeof progress.status !== 'string') throw new TypeError('progressReader result.status must be a string');
  if (progress.phaseCount !== null && (!Number.isSafeInteger(progress.phaseCount) || progress.phaseCount < 0)) throw new TypeError('progressReader result.phaseCount must be null or a nonnegative integer');
  if (progress.phase !== null && typeof progress.phase !== 'object') throw new TypeError('progressReader result.phase must be null or an object');
  if (progress.phases !== null) {
    if (!Array.isArray(progress.phases) || progress.phases.length !== progress.phaseCount) throw new TypeError('progressReader result.phases must be null or an array matching phaseCount');
    progress.phases.forEach((phase, index) => {
      if (!phase || typeof phase !== 'object' || Array.isArray(phase)) throw new TypeError(`progressReader result.phases[${index}] must be an object`);
      if (!Number.isSafeInteger(phase.number) || phase.number < 0) throw new TypeError(`progressReader result.phases[${index}].number must be a nonnegative integer`);
      if (phase.position !== index + 1) throw new TypeError(`progressReader result.phases[${index}].position must equal ${index + 1}`);
      if (typeof phase.title !== 'string' || phase.title.length > 120) throw new TypeError(`progressReader result.phases[${index}].title must be a string of at most 120 characters`);
      for (const field of ['tasksDone', 'tasksTotal']) {
        if (!Number.isSafeInteger(phase[field]) || phase[field] < 0) throw new TypeError(`progressReader result.phases[${index}].${field} must be a nonnegative integer`);
      }
      if (phase.tasksDone > phase.tasksTotal) throw new TypeError(`progressReader result.phases[${index}].tasksDone must not exceed tasksTotal`);
    });
  }
  if (progress.tasksDone !== null && (!Number.isSafeInteger(progress.tasksDone) || progress.tasksDone < 0)) throw new TypeError('progressReader result.tasksDone must be null or a nonnegative integer');
  if (progress.tasksTotal !== null && (!Number.isSafeInteger(progress.tasksTotal) || progress.tasksTotal < 0)) throw new TypeError('progressReader result.tasksTotal must be null or a nonnegative integer');
  if (source.optional && ['missing', 'no_phases'].includes(progress.status)) return null;
  return progressOfRun(run, progress);
}

/**
 * Every phase of a run's plan, for review scope (Spec §5.1): its required progress file, or the
 * optional plan.md in its notes, which an adaptive run has not. `absent` is a plan that does not exist, told apart from one that
 * cannot be read, which names why in `detail`; a required plan's absence is reported, not taken
 * for unphased work.
 */
export async function readRunPlanBreakdown({ run, fs = defaultFs } = {}) {
  if (typeof run?.worktreePath !== 'string' || !path.isAbsolute(run.worktreePath)) throw new TypeError('readRunPlanBreakdown: run.worktreePath must be an absolute path');
  const source = progressSourceOf(run, null);
  const required = source !== null && !source.optional;
  const answer = (status, phases = []) => ({ status, required, phases });
  const unreadable = detail => ({ ...answer('unreadable'), detail: String(detail).slice(0, 200) });
  if (source === null) return answer('absent');
  let presence;
  try { presence = await inspectProgressFile({ worktreePath: run.worktreePath, progressFile: source.file, fs }); }
  catch (error) { return unreadable(error?.code ?? error?.message ?? 'inspection failed'); }
  if (presence === 'missing') return answer('absent');
  if (presence !== 'present') return unreadable(presence);
  let markdown;
  try {
    const target = path.resolve(run.worktreePath, source.file);
    if ((await fs.stat(target)).size > LIMIT) return unreadable('file exceeds 1 MiB');
    markdown = await fs.readFile(target, 'utf8');
  } catch (error) { return unreadable(error?.code ?? error?.message ?? 'read failed'); }
  const phases = phasesOfRun(run, parsePhaseBreakdown(markdown));
  return phases.length === 0 ? answer('no_phases') : answer('phased', phases);
}
