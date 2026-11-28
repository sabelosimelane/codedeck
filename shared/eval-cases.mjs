/**
 * Role evals: pure validation of the create/update body, the stored manifest and each
 * check (Spec §4.2, §4.3, §7.1), plus the pure validation verdict (Spec §8.3).
 *
 * Everything here is pure: no database, no filesystem, no Git. The server and the
 * client both import it, so error shapes stay identical on both sides.
 */

export const CASE_KINDS = ['developer', 'reviewer', 'tester'];
export const CASE_STATES = ['draft', 'ready', 'retired'];
export const CHECK_EXPECTS = ['pass', 'fail'];
export const TICK_EXPECTS = ['ticked', 'unticked'];
export const EVAL_SIGNALS = ['COMPLETE', 'CONTINUE'];

const COMMIT_ID = /^[0-9a-f]{40}$/;
const CHECK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const PATCH_BYTES_MAX = 4 * 1024 * 1024;
const NOTE_BYTES_MAX = 256 * 1024;

export const EVAL_LIMITS = {
  nameMin: 1,
  nameMax: 80,
  roleMin: 1,
  roleMax: 32,
  repositoryMax: 100,
  promptMin: 1,
  promptMax: 20000,
  notesMax: 8,
  checksMin: 1,
  checksMax: 40,
  ticksMax: 40,
  hiddenPathsMax: 200,
  referenceSecMin: 1,
  referenceSecMax: 86400,
  timeLimitSecMin: 60,
  timeLimitSecMax: 86400,
  checkLabelMax: 120,
  checkCommandMax: 2000,
  timeoutSecMin: 5,
  timeoutSecMax: 3600,
  noteNameMax: 200,
  pathMax: 1024,
};

/** A validation failure carrying every failed field, for a 400 with an `errors` array. */
export class EvalCaseError extends Error {
  constructor(message, errors, options) {
    super(message, options);
    this.status = 400;
    this.errors = errors;
  }
}

const failed = (errors) => new EvalCaseError('One or more fields failed validation.', errors);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCommitId(value) {
  return typeof value === 'string' && COMMIT_ID.test(value);
}

/** A path inside a repository: relative, bounded, no escape. */
function isRepositoryPath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > EVAL_LIMITS.pathMax) return false;
  if (value.includes('\0') || CONTROL.test(value)) return false;
  if (value.startsWith('/') || value === '.' || value === '..') return false;
  return !value.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function isNoteName(value) {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= EVAL_LIMITS.noteNameMax
    && !value.includes('/') && !value.includes('\\') && !value.includes('\0')
    && value !== '.' && value !== '..';
}

/** `{ from, to }` commits or `{ patch }` text; null stays null. */
function readCommitRange(value, field, errors) {
  if (value === null) return null;
  if (!isRecord(value)) {
    errors.push({ field, message: 'Use null, { from, to } commits or { patch } text' });
    return undefined;
  }
  const keys = Object.keys(value);
  if (keys.length === 2 && value.from !== undefined && value.to !== undefined) {
    if (!isCommitId(value.from) || !isCommitId(value.to)) {
      errors.push({ field, message: 'from and to must be 40 hexadecimal characters' });
      return undefined;
    }
    return { from: value.from, to: value.to };
  }
  if (keys.length === 1 && value.patch !== undefined) {
    if (typeof value.patch !== 'string' || value.patch.length === 0 || Buffer.byteLength(value.patch, 'utf8') > PATCH_BYTES_MAX) {
      errors.push({ field, message: `patch must be 1–${PATCH_BYTES_MAX} bytes of unified diff text` });
      return undefined;
    }
    return { patch: value.patch };
  }
  errors.push({ field, message: 'Use null, { from, to } commits or { patch } text' });
  return undefined;
}

function readNotes(value, errors) {
  if (!Array.isArray(value)) {
    errors.push({ field: 'notes', message: `Use 0–${EVAL_LIMITS.notesMax} notes` });
    return undefined;
  }
  if (value.length > EVAL_LIMITS.notesMax) {
    errors.push({ field: 'notes', message: `Use at most ${EVAL_LIMITS.notesMax} notes` });
    return undefined;
  }
  let sound = true;
  const notes = value.map((entry, index) => {
    if (!isRecord(entry) || !isNoteName(entry.name)) {
      errors.push({ field: `notes[${index}].name`, message: 'Use a file name without a path' });
      sound = false;
      return null;
    }
    if (typeof entry.content !== 'string' || Buffer.byteLength(entry.content, 'utf8') > NOTE_BYTES_MAX) {
      errors.push({ field: `notes[${index}].content`, message: `Use at most ${NOTE_BYTES_MAX} bytes of text` });
      sound = false;
      return null;
    }
    return { name: entry.name, content: entry.content };
  });
  return sound ? notes : undefined;
}

function readTicks(value, errors) {
  if (!Array.isArray(value)) {
    errors.push({ field: 'ticks', message: `Use 0–${EVAL_LIMITS.ticksMax} ticks` });
    return undefined;
  }
  if (value.length > EVAL_LIMITS.ticksMax) {
    errors.push({ field: 'ticks', message: `Use at most ${EVAL_LIMITS.ticksMax} ticks` });
    return undefined;
  }
  let sound = true;
  const ticks = value.map((entry, index) => {
    if (!isRecord(entry)) {
      errors.push({ field: `ticks[${index}]`, message: 'Use { task, expect }' });
      sound = false;
      return null;
    }
    if (typeof entry.task !== 'string' || entry.task.length === 0 || entry.task.length > 1000) {
      errors.push({ field: `ticks[${index}].task`, message: 'Use the 1–1000 character text of a task line' });
      sound = false;
    }
    if (!TICK_EXPECTS.includes(entry.expect)) {
      errors.push({ field: `ticks[${index}].expect`, message: `Use one of ${TICK_EXPECTS.join(', ')}` });
      sound = false;
    }
    return sound ? { task: entry.task, expect: entry.expect } : null;
  });
  return sound ? ticks : undefined;
}

/** One check of §4.3; `index` names the field in every error. */
export function validateCheck(raw, index) {
  const errors = [];
  const at = (name) => `checks[${index}].${name}`;
  if (!isRecord(raw)) throw failed([{ field: `checks[${index}]`, message: 'Use an object' }]);
  if (typeof raw.id !== 'string' || !CHECK_ID.test(raw.id)) errors.push({ field: at('id'), message: 'Use 1–40 characters of A–Z a–z 0–9 - _' });
  if (typeof raw.label !== 'string' || raw.label.length < 1 || raw.label.length > EVAL_LIMITS.checkLabelMax) {
    errors.push({ field: at('label'), message: `Use 1–${EVAL_LIMITS.checkLabelMax} characters` });
  }
  if (typeof raw.command !== 'string' || raw.command.length < 1 || raw.command.length > EVAL_LIMITS.checkCommandMax) {
    errors.push({ field: at('command'), message: `Use 1–${EVAL_LIMITS.checkCommandMax} characters` });
  }
  if (typeof raw.patch !== 'boolean') errors.push({ field: at('patch'), message: 'Use true or false' });
  if (!CHECK_EXPECTS.includes(raw.expect)) errors.push({ field: at('expect'), message: `Use one of ${CHECK_EXPECTS.join(', ')}` });
  if (!CHECK_EXPECTS.includes(raw.before)) errors.push({ field: at('before'), message: `Use one of ${CHECK_EXPECTS.join(', ')}` });
  if (typeof raw.required !== 'boolean') errors.push({ field: at('required'), message: 'Use true or false' });
  if (!Number.isInteger(raw.timeoutSec) || raw.timeoutSec < EVAL_LIMITS.timeoutSecMin || raw.timeoutSec > EVAL_LIMITS.timeoutSecMax) {
    errors.push({ field: at('timeoutSec'), message: `Use an integer from ${EVAL_LIMITS.timeoutSecMin} to ${EVAL_LIMITS.timeoutSecMax}` });
  }
  if (errors.length > 0) throw failed(errors);
  return {
    id: raw.id,
    label: raw.label,
    command: raw.command,
    patch: raw.patch,
    expect: raw.expect,
    before: raw.before,
    required: raw.required,
    timeoutSec: raw.timeoutSec,
  };
}

const CREATE_FIELDS = [
  'name', 'role', 'kind', 'project', 'repository', 'sourceCommit', 'seed', 'seedCommitted',
  'solution', 'hidden', 'prompt', 'readOnly', 'progressFile', 'notes', 'setup', 'checks',
  'checkPatches', 'ticks', 'signal', 'referenceSec', 'timeLimitSec',
];

/** The §7.1 create/update body; every failed field is reported. */
export function validateCreateBody(raw) {
  if (!isRecord(raw)) throw failed([{ field: 'body', message: 'Use an object' }]);
  const errors = [];
  for (const field of Object.keys(raw)) {
    if (!CREATE_FIELDS.includes(field)) errors.push({ field, message: 'Unknown field' });
  }
  const {
    name, role, kind, project, repository, sourceCommit, seed, seedCommitted, solution,
    hidden, prompt, readOnly, progressFile, notes, setup, checks, checkPatches, ticks,
    signal, referenceSec, timeLimitSec,
  } = raw;

  if (typeof name !== 'string' || name.length < EVAL_LIMITS.nameMin || name.length > EVAL_LIMITS.nameMax) {
    errors.push({ field: 'name', message: `Use ${EVAL_LIMITS.nameMin}–${EVAL_LIMITS.nameMax} characters` });
  }
  if (typeof role !== 'string' || role.length < EVAL_LIMITS.roleMin || role.length > EVAL_LIMITS.roleMax) {
    errors.push({ field: 'role', message: `Use ${EVAL_LIMITS.roleMin}–${EVAL_LIMITS.roleMax} characters` });
  }
  if (!CASE_KINDS.includes(kind)) errors.push({ field: 'kind', message: `Use one of ${CASE_KINDS.join(', ')}` });
  if (typeof project !== 'string' || project.trim().length === 0) errors.push({ field: 'project', message: 'Use a project name' });
  if (typeof repository !== 'string' || repository.length < 1 || repository.length > EVAL_LIMITS.repositoryMax
    || repository.includes('/') || repository === '.' || repository === '..') {
    errors.push({ field: 'repository', message: 'Use the folder name of one of the project\'s repositories' });
  }
  if (!isCommitId(sourceCommit)) errors.push({ field: 'sourceCommit', message: 'Use 40 hexadecimal characters' });

  const seedValue = readCommitRange(seed, 'seed', errors);
  if (typeof seedCommitted !== 'boolean') errors.push({ field: 'seedCommitted', message: 'Use true or false' });
  const solutionValue = readCommitRange(solution, 'solution', errors);

  let hiddenValue;
  if (!isRecord(hidden) || !isCommitId(hidden.commit) || !Array.isArray(hidden.paths)) {
    errors.push({ field: 'hidden', message: 'Use { commit, paths }' });
  } else if (hidden.paths.length > EVAL_LIMITS.hiddenPathsMax || hidden.paths.some((entry) => !isRepositoryPath(entry))) {
    errors.push({ field: 'hidden', message: `Use 0–${EVAL_LIMITS.hiddenPathsMax} repository paths` });
  } else {
    hiddenValue = { commit: hidden.commit, paths: [...hidden.paths] };
  }

  if (typeof prompt !== 'string' || prompt.length < EVAL_LIMITS.promptMin || prompt.length > EVAL_LIMITS.promptMax) {
    errors.push({ field: 'prompt', message: `Use ${EVAL_LIMITS.promptMin}–${EVAL_LIMITS.promptMax} characters` });
  }
  if (typeof readOnly !== 'boolean') errors.push({ field: 'readOnly', message: 'Use true or false' });
  if (progressFile !== null && !isRepositoryPath(progressFile)) {
    errors.push({ field: 'progressFile', message: 'Use a repository path or null' });
  }
  const notesValue = readNotes(notes, errors);
  if (typeof setup !== 'boolean') errors.push({ field: 'setup', message: 'Use true or false' });

  let checksValue;
  if (!Array.isArray(checks) || checks.length < EVAL_LIMITS.checksMin || checks.length > EVAL_LIMITS.checksMax) {
    errors.push({ field: 'checks', message: `Use ${EVAL_LIMITS.checksMin}–${EVAL_LIMITS.checksMax} checks` });
  } else {
    checksValue = [];
    const seen = new Set();
    checks.forEach((rawCheck, index) => {
      try {
        const parsed = validateCheck(rawCheck, index);
        if (seen.has(parsed.id)) {
          errors.push({ field: `checks[${index}].id`, message: 'Use an id no other check uses' });
        } else {
          seen.add(parsed.id);
          checksValue.push(parsed);
        }
      } catch (error) {
        if (error instanceof EvalCaseError) errors.push(...error.errors);
        else throw error;
      }
    });
    if (checksValue.length !== checks.length) checksValue = undefined;
  }

  let patchesValue;
  if (!isRecord(checkPatches)) {
    errors.push({ field: 'checkPatches', message: 'Use an object of check id to patch text' });
  } else if (checksValue) {
    const patched = new Set(checksValue.filter((entry) => entry.patch).map((entry) => entry.id));
    patchesValue = {};
    let patchesSound = true;
    for (const [id, text] of Object.entries(checkPatches)) {
      if (!patched.has(id)) {
        errors.push({ field: 'checkPatches', message: `${id} is not the id of a check with patch true` });
        patchesSound = false;
      } else if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > PATCH_BYTES_MAX) {
        errors.push({ field: 'checkPatches', message: `${id} must be 1–${PATCH_BYTES_MAX} bytes of unified diff text` });
        patchesSound = false;
      } else {
        patchesValue[id] = text;
      }
    }
    for (const id of patched) {
      if (!Object.hasOwn(checkPatches, id)) {
        errors.push({ field: 'checkPatches', message: `${id} needs its patch text` });
        patchesSound = false;
      }
    }
    if (!patchesSound) patchesValue = undefined;
  }

  const ticksValue = readTicks(ticks, errors);
  if (signal !== null && !EVAL_SIGNALS.includes(signal)) {
    errors.push({ field: 'signal', message: `Use one of ${EVAL_SIGNALS.join(', ')} or null` });
  }
  if (!Number.isInteger(referenceSec) || referenceSec < EVAL_LIMITS.referenceSecMin || referenceSec > EVAL_LIMITS.referenceSecMax) {
    errors.push({ field: 'referenceSec', message: `Use an integer from ${EVAL_LIMITS.referenceSecMin} to ${EVAL_LIMITS.referenceSecMax}` });
  }
  if (!Number.isInteger(timeLimitSec) || timeLimitSec < EVAL_LIMITS.timeLimitSecMin || timeLimitSec > EVAL_LIMITS.timeLimitSecMax) {
    errors.push({ field: 'timeLimitSec', message: `Use an integer from ${EVAL_LIMITS.timeLimitSecMin} to ${EVAL_LIMITS.timeLimitSecMax}` });
  }

  if (errors.length > 0) throw failed(errors);
  return {
    name,
    role,
    kind,
    project,
    repository,
    sourceCommit,
    seed: seedValue ?? null,
    seedCommitted,
    solution: solutionValue ?? null,
    hidden: hiddenValue,
    prompt,
    readOnly,
    progressFile,
    notes: notesValue ?? [],
    setup,
    checks: checksValue ?? [],
    checkPatches: patchesValue ?? {},
    ticks: ticksValue ?? [],
    signal,
    referenceSec,
    timeLimitSec,
  };
}

/**
 * The stored manifest: the §4.2 fields plus what §4.4 needs to list the case's files —
 * `solution` as a presence marker and `hiddenCommit` beside `hiddenPaths`. Patch texts
 * are never stored; `{ patch: true }` says the file exists.
 */
export function normalizeManifest(value) {
  const notes = (value.notes ?? []).map((entry) => ({
    name: entry.name,
    bytes: Buffer.byteLength(entry.content ?? '', 'utf8'),
  }));
  const presence = (range) => {
    if (range === null || range === undefined) return null;
    if (range.patch !== undefined) return { patch: true };
    return { from: range.from, to: range.to };
  };
  return {
    sourceCommit: value.sourceCommit,
    seed: presence(value.seed),
    seedCommitted: value.seedCommitted,
    solution: presence(value.solution),
    prompt: value.prompt,
    readOnly: value.readOnly,
    progressFile: value.progressFile,
    notes,
    setup: value.setup,
    checks: value.checks,
    ticks: value.ticks,
    signal: value.signal,
    hiddenCommit: value.hidden.commit,
    hiddenPaths: [...value.hidden.paths],
    referenceSec: value.referenceSec,
    timeLimitSec: value.timeLimitSec,
  };
}

function readPresence(value, field, errors) {
  if (value === null) return null;
  if (!isRecord(value)) {
    errors.push({ field, message: 'Use null, { from, to } or { patch: true }' });
    return undefined;
  }
  const keys = Object.keys(value);
  if (keys.length === 2 && isCommitId(value.from) && isCommitId(value.to)) return { from: value.from, to: value.to };
  if (keys.length === 1 && value.patch === true) return { patch: true };
  errors.push({ field, message: 'Use null, { from, to } or { patch: true }' });
  return undefined;
}

/** A manifest as the store holds it; every failed field is reported. */
export function validateManifest(raw) {
  if (!isRecord(raw)) throw failed([{ field: 'manifest', message: 'Use an object' }]);
  const errors = [];
  const {
    sourceCommit, seed, seedCommitted, solution, prompt, readOnly, progressFile, notes,
    setup, checks, ticks, signal, hiddenCommit, hiddenPaths, referenceSec, timeLimitSec,
  } = raw;

  if (!isCommitId(sourceCommit)) errors.push({ field: 'sourceCommit', message: 'Use 40 hexadecimal characters' });
  const seedValue = readPresence(seed, 'seed', errors);
  if (typeof seedCommitted !== 'boolean') errors.push({ field: 'seedCommitted', message: 'Use true or false' });
  const solutionValue = readPresence(solution, 'solution', errors);
  if (typeof prompt !== 'string' || prompt.length < EVAL_LIMITS.promptMin || prompt.length > EVAL_LIMITS.promptMax) {
    errors.push({ field: 'prompt', message: `Use ${EVAL_LIMITS.promptMin}–${EVAL_LIMITS.promptMax} characters` });
  }
  if (typeof readOnly !== 'boolean') errors.push({ field: 'readOnly', message: 'Use true or false' });
  if (progressFile !== null && !isRepositoryPath(progressFile)) {
    errors.push({ field: 'progressFile', message: 'Use a repository path or null' });
  }
  if (!Array.isArray(notes) || notes.length > EVAL_LIMITS.notesMax
    || notes.some((entry) => !isRecord(entry) || !isNoteName(entry.name) || !Number.isInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > NOTE_BYTES_MAX)) {
    errors.push({ field: 'notes', message: `Use 0–${EVAL_LIMITS.notesMax} notes of { name, bytes }` });
  }
  if (typeof setup !== 'boolean') errors.push({ field: 'setup', message: 'Use true or false' });
  let checksValue;
  if (!Array.isArray(checks) || checks.length < EVAL_LIMITS.checksMin || checks.length > EVAL_LIMITS.checksMax) {
    errors.push({ field: 'checks', message: `Use ${EVAL_LIMITS.checksMin}–${EVAL_LIMITS.checksMax} checks` });
  } else {
    checksValue = [];
    const seen = new Set();
    checks.forEach((rawCheck, index) => {
      try {
        const parsed = validateCheck(rawCheck, index);
        if (seen.has(parsed.id)) errors.push({ field: `checks[${index}].id`, message: 'Use an id no other check uses' });
        else {
          seen.add(parsed.id);
          checksValue.push(parsed);
        }
      } catch (error) {
        if (error instanceof EvalCaseError) errors.push(...error.errors);
        else throw error;
      }
    });
    if (checksValue.length !== checks.length) checksValue = undefined;
  }
  const ticksValue = readTicks(ticks, errors);
  if (signal !== null && !EVAL_SIGNALS.includes(signal)) {
    errors.push({ field: 'signal', message: `Use one of ${EVAL_SIGNALS.join(', ')} or null` });
  }
  if (!isCommitId(hiddenCommit)) errors.push({ field: 'hiddenCommit', message: 'Use 40 hexadecimal characters' });
  if (!Array.isArray(hiddenPaths) || hiddenPaths.length > EVAL_LIMITS.hiddenPathsMax
    || hiddenPaths.some((entry) => !isRepositoryPath(entry))) {
    errors.push({ field: 'hiddenPaths', message: `Use 0–${EVAL_LIMITS.hiddenPathsMax} repository paths` });
  }
  if (!Number.isInteger(referenceSec) || referenceSec < EVAL_LIMITS.referenceSecMin || referenceSec > EVAL_LIMITS.referenceSecMax) {
    errors.push({ field: 'referenceSec', message: `Use an integer from ${EVAL_LIMITS.referenceSecMin} to ${EVAL_LIMITS.referenceSecMax}` });
  }
  if (!Number.isInteger(timeLimitSec) || timeLimitSec < EVAL_LIMITS.timeLimitSecMin || timeLimitSec > EVAL_LIMITS.timeLimitSecMax) {
    errors.push({ field: 'timeLimitSec', message: `Use an integer from ${EVAL_LIMITS.timeLimitSecMin} to ${EVAL_LIMITS.timeLimitSecMax}` });
  }

  if (errors.length > 0) throw failed(errors);
  return {
    sourceCommit,
    seed: seedValue ?? null,
    seedCommitted,
    solution: solutionValue ?? null,
    prompt,
    readOnly,
    progressFile,
    notes: notes.map((entry) => ({ name: entry.name, bytes: entry.bytes })),
    setup,
    checks: checksValue ?? [],
    ticks: ticksValue ?? [],
    signal,
    hiddenCommit,
    hiddenPaths: [...hiddenPaths],
    referenceSec,
    timeLimitSec,
  };
}

/**
 * The pure validation verdict of §8.3: every check's observed outcome must equal its
 * `before` (and its `expect` after a solution), at least one required check must be
 * able to fail, and a `developer` or `reviewer` case must have a solution.
 */
export function computeValidationVerdict({ kind, checks, before, after, hasSolution }) {
  const problems = [];
  const beforeById = new Map((before ?? []).map((entry) => [entry?.checkId, entry?.observed]));
  const afterById = new Map((after ?? []).map((entry) => [entry?.checkId, entry?.observed]));

  for (const check of checks ?? []) {
    const observed = beforeById.get(check.id);
    if (observed === undefined) problems.push(`Check ${check.id} was not run before the solution.`);
    else if (observed !== check.before) problems.push(`Check ${check.id} was ${observed} before the solution but must be ${check.before}.`);
  }
  if (hasSolution) {
    if (!Array.isArray(after)) {
      problems.push('The case has a solution but was not run after it.');
    } else {
      for (const check of checks ?? []) {
        const observed = afterById.get(check.id);
        if (observed === undefined) problems.push(`Check ${check.id} was not run after the solution.`);
        else if (observed !== check.expect) problems.push(`Check ${check.id} was ${observed} after the solution but must be ${check.expect}.`);
      }
    }
  }
  const canFail = (checks ?? []).some((check) => check.required && check.before !== check.expect);
  if (!canFail) problems.push('The case cannot fail: at least one required check must expect a different outcome than its outcome before the solution.');
  if ((kind === 'developer' || kind === 'reviewer') && !hasSolution) {
    problems.push(`A ${kind} case must have a solution.`);
  }

  return { passed: problems.length === 0, problems };
}

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/** One stored validation of §7.3; every failed field is reported. */
export function validateValidationRecord(raw) {
  if (!isRecord(raw)) throw failed([{ field: 'validation', message: 'Use an object' }]);
  const errors = [];
  if (!Number.isInteger(raw.revision) || raw.revision < 1) errors.push({ field: 'validation.revision', message: 'Use an integer ≥ 1' });
  if (typeof raw.at !== 'string' || !ISO_STAMP.test(raw.at) || Number.isNaN(Date.parse(raw.at))) {
    errors.push({ field: 'validation.at', message: 'Use an ISO-8601 timestamp' });
  }
  if (typeof raw.passed !== 'boolean') errors.push({ field: 'validation.passed', message: 'Use true or false' });
  const readOutcomes = (value, field) => {
    if (value === null) return null;
    if (!Array.isArray(value)) {
      errors.push({ field, message: 'Use a list of check outcomes or null' });
      return undefined;
    }
    let sound = true;
    const outcomes = value.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.checkId !== 'string' || !CHECK_ID.test(entry.checkId)) {
        errors.push({ field: `${field}[${index}].checkId`, message: 'Use a check id' });
        sound = false;
        return null;
      }
      if (!CHECK_EXPECTS.includes(entry.expected) || !CHECK_EXPECTS.includes(entry.observed)) {
        errors.push({ field: `${field}[${index}]`, message: 'Use expected and observed of pass or fail' });
        sound = false;
        return null;
      }
      if (entry.exitCode !== null && !Number.isInteger(entry.exitCode)) {
        errors.push({ field: `${field}[${index}].exitCode`, message: 'Use an integer or null' });
        sound = false;
        return null;
      }
      if (!Number.isInteger(entry.ms) || entry.ms < 0) {
        errors.push({ field: `${field}[${index}].ms`, message: 'Use a nonnegative integer' });
        sound = false;
        return null;
      }
      if (typeof entry.timedOut !== 'boolean') {
        errors.push({ field: `${field}[${index}].timedOut`, message: 'Use true or false' });
        sound = false;
        return null;
      }
      return { checkId: entry.checkId, expected: entry.expected, observed: entry.observed, exitCode: entry.exitCode, ms: entry.ms, timedOut: entry.timedOut };
    });
    return sound ? outcomes : undefined;
  };
  const before = readOutcomes(raw.before, 'validation.before');
  const after = readOutcomes(raw.after, 'validation.after');
  if (before === null) errors.push({ field: 'validation.before', message: 'Use a list of check outcomes' });
  if (!Array.isArray(raw.problems) || raw.problems.some((entry) => typeof entry !== 'string')) {
    errors.push({ field: 'validation.problems', message: 'Use a list of words' });
  }
  if (errors.length > 0) throw failed(errors);
  return { revision: raw.revision, at: raw.at, passed: raw.passed, before, after, problems: [...raw.problems] };
}

/** The file names §4.4 requires for a manifest: the manifest is the list of what must exist. */
export function expectedCaseFiles(manifest) {
  const names = ['source.tar'];
  if (manifest.seed !== null && manifest.seed !== undefined) names.push('seed.patch');
  if (manifest.solution !== null && manifest.solution !== undefined) names.push('solution.patch');
  for (const check of manifest.checks ?? []) {
    if (check.patch) names.push(`checks/${check.id}.patch`);
  }
  for (const entry of manifest.notes ?? []) names.push(`notes/${entry.name}`);
  for (const entry of manifest.hiddenPaths ?? []) names.push(`hidden/${entry}`);
  return names;
}
