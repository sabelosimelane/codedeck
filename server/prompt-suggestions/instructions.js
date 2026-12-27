// The project instructions that apply to an agent working in one folder of a worktree.
//
// Every provider gets AGENTS.md and CLAUDE.md, plus the fixed-name project files its own public
// documentation says it loads by itself:
// - Codex: AGENTS.override.md, which replaces the AGENTS.md of the same folder
//   (learn.chatgpt.com/docs/agent-configuration/agents-md).
// - Claude Code: .claude/CLAUDE.md and CLAUDE.local.md, read after CLAUDE.md
//   (code.claude.com/docs/en/memory).
// - Antigravity: GEMINI.md, beside AGENTS.md (antigravity.google/docs/rules).
//
// Not read: files outside the worktree (a user's or an organization's own instructions), what a file
// @imports (its text keeps the line), and folders of rules such as .cursor/rules, .kiro/steering,
// .claude/rules and .agents/rules, whose rules may apply to some files only.
import path from 'node:path';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';

const SHARED = ['AGENTS.md', 'CLAUDE.md'];
// In one folder, from the lowest precedence to the highest.
const FILES = {
  codex: ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md'],
  claude: [...SHARED, '.claude/CLAUDE.md', 'CLAUDE.local.md'],
  agy: [...SHARED, 'GEMINI.md'],
};

class Unavailable extends Error {}

const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

function requireField(field, passes, expectation) {
  if (!passes) throw new Error(`project instructions field ${field}: ${expectation}`);
}

function requireInput(input, deps) {
  requireField('input', input !== null && typeof input === 'object', 'must be an object');
  requireField('hostId', nonblank(input.hostId), 'must be nonblank text');
  requireField('provider', SUGGESTION_PROVIDERS.includes(input.provider), 'must be a supported terminal provider');
  requireField('cwd', absolute(input.cwd), 'must be an absolute path');
  requireField('worktreeRoot', absolute(input.worktreeRoot), 'must be an absolute path');
  requireField('deps', deps !== null && typeof deps === 'object', 'must be an object');
  requireField('deps.hostId', nonblank(deps.hostId), 'must be nonblank text');
  requireField('deps.fs', deps.fs !== null && typeof deps.fs === 'object', 'must be a host file system');
  for (const name of ['lstat', 'realpath', 'readFile']) {
    requireField(`deps.fs.${name}`, typeof deps.fs[name] === 'function', 'must be a function');
  }
}

/** A file system operation, answered by the async or sync driver on the bound host. */
function* ask(method, target) {
  try {
    return yield { method, target };
  } catch (cause) {
    throw new Unavailable('the host could not answer', { cause });
  }
}

/** Only ENOENT says that nothing is there; a refused or failed look does not. */
function* exists(target) {
  try {
    yield* ask('lstat', target);
    return true;
  } catch (error) {
    if (error.cause?.code === 'ENOENT') return false;
    throw error;
  }
}

/** The names from the root to a canonical path in the worktree's own repository, Git's folder excluded. */
function* namesWithin(root, target, { isFolder }) {
  const relative = path.relative(root, target);
  const names = relative === '' ? [] : relative.split(path.sep);
  if (names[0] === '..' || path.isAbsolute(relative)) throw new Unavailable('outside the worktree');
  if (names.includes('.git')) throw new Unavailable('inside the Git folder');
  for (let depth = 1; depth <= (isFolder ? names.length : names.length - 1); depth += 1) {
    if (yield* exists(path.join(root, ...names.slice(0, depth), '.git'))) throw new Unavailable('in a nested repository');
  }
  return names;
}

/** `{ canonical, text }` of one file, or null when it is not there. */
function* readInstruction(root, folder, file) {
  const parts = file.split('/');
  // Each part by itself, because a broken link on the way looks like an absent file.
  for (let count = 1; count <= parts.length; count += 1) {
    const place = path.join(folder, ...parts.slice(0, count));
    if (!(yield* exists(place))) return null;
    yield* ask('realpath', place);
  }
  const canonical = yield* ask('realpath', path.join(folder, ...parts));
  yield* namesWithin(root, canonical, { isFolder: false });
  // Checked before it is opened: reading a named pipe would never end.
  if (!(yield* ask('lstat', canonical)).isFile()) throw new Unavailable('not a regular file');
  const bytes = yield* ask('readFile', canonical);
  try {
    return { canonical, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch (cause) {
    throw new Unavailable('the instruction file is not valid UTF-8', { cause });
  }
}

function* readAll({ provider, cwd, worktreeRoot }) {
  const root = yield* ask('realpath', worktreeRoot);
  const workingFolder = yield* ask('realpath', cwd);
  const names = yield* namesWithin(root, workingFolder, { isFolder: true });
  if (!(yield* ask('lstat', workingFolder)).isDirectory()) throw new Unavailable('not a folder');

  // By canonical file. Setting it again after a delete moves it to the later place, the stronger one.
  const applicable = new Map();
  for (let depth = 0; depth <= names.length; depth += 1) {
    const inFolder = names.slice(0, depth);
    const entries = new Map();
    for (const file of FILES[provider] ?? SHARED) {
      const entry = yield* readInstruction(root, path.join(root, ...inFolder), file);
      if (entry !== null && entry.text !== '') entries.set(file, entry);
    }
    if (entries.has('AGENTS.override.md')) entries.delete('AGENTS.md');
    for (const [file, { canonical, text }] of entries) {
      applicable.delete(canonical);
      applicable.set(canonical, { path: [...inFolder, file].join('/'), text });
    }
  }
  return [...applicable.values()];
}

async function readAsynchronously(walk, fs) {
  let step = walk.next();
  while (!step.done) {
    const { method, target } = step.value;
    let answer;
    try {
      answer = await fs[method](target);
    } catch (error) {
      step = walk.throw(error);
      continue;
    }
    step = walk.next(answer);
  }
  return step.value;
}

function readSynchronously(walk, fs) {
  let step = walk.next();
  while (!step.done) {
    const { method, target } = step.value;
    let answer;
    try {
      answer = fs[method](target);
    } catch (error) {
      step = walk.throw(error);
      continue;
    }
    if (typeof answer?.then === 'function') {
      void Promise.resolve(answer).catch(() => {
        // Safe to ignore: the TypeError below already reports the broken contract, whatever the promise does.
      });
      throw new TypeError(`project instructions field deps.fs.${method} must be synchronous`);
    }
    step = walk.next(answer);
  }
  return step.value;
}

/**
 * `{ instructions: [{ path, text }] }` for an agent in `cwd`, from the lowest precedence to the
 * highest: from the worktree root down, the nearest folder last. The list is empty only when a
 * complete check found none. `{ reason: 'instructions_unavailable' }` when any applicable file could
 * not be established, so that advice is never given on a part of the rules.
 *
 * `deps.fs` is the file system of `deps.hostId` (`createHostFs`). A session on another host is never
 * answered from it, even where the same path exists. Input that breaks the contract throws.
 */
export async function resolveInstructions(input, deps = null) {
  requireInput(input, deps);
  if (input.hostId !== deps.hostId) return { reason: 'instructions_unavailable' };
  try {
    return { instructions: await readAsynchronously(readAll(input), deps.fs) };
  } catch (error) {
    // The reason is what the owner is shown; anything else is a defect here and goes on.
    if (error instanceof Unavailable) return { reason: 'instructions_unavailable' };
    throw error;
  }
}

/** Resolve the same evidence inline using the bound host's synchronous file system. */
export function resolveInstructionsNow(input, deps = null) {
  requireInput(input, deps);
  if (input.hostId !== deps.hostId) return { reason: 'instructions_unavailable' };
  try {
    return { instructions: readSynchronously(readAll(input), deps.fs) };
  } catch (error) {
    if (error instanceof Unavailable) return { reason: 'instructions_unavailable' };
    throw error;
  }
}
