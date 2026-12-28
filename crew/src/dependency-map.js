/**
 * The files of a repository that a JavaScript check loads, read from its source without running it.
 * `null` means the list is not proven complete (Spec §6.3): anything that can load or read a file
 * this reading cannot name ends it.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { absolute, demand } from './guard.js';

export const SCRIPT = /\.(?:[cm]?js|[cm]?ts)$/;
/** Kinds of file that load nothing by themselves. Any other kind that is not a script is not read. */
const LEAF = /\.(?:json|txt|md|csv|yaml|yml|html|css|svg|snap)$/;
const EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.json', '.jsx', '.tsx'];
const WRITTEN_AS = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
/** Modules and packages that read, run or load files by name. */
const OPEN_ENDED = new Set(['fs', 'fs/promises', 'child_process', 'worker_threads', 'cluster', 'vm', 'module', 'repl', 'sqlite',
  'fs-extra', 'graceful-fs', 'glob', 'fast-glob', 'globby', 'execa', 'cross-spawn', 'shelljs', 'chokidar', 'jiti']);
const LOADERS = new Set(['eval', 'createRequire', 'getBuiltinModule', 'dlopen', 'loadEnvFile', 'toMatchFileSnapshot']);
/** Objects whose members load files: a member named by a computed value hides which. */
const HOLDERS = new Set(['process', 'globalThis', 'module']);
const MOCKS = new Set(['mock', 'doMock', 'importActual', 'importMock', 'requireActual', 'requireMock', 'unstable_mockModule']);
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);
const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;

class Unreadable extends Error {}

/** Words, strings and punctuation of a script; comments and regular expressions are left out. */
export function scriptTokens(source) {
  const tokens = [];
  let at = 0;
  const fail = () => { throw new Unreadable(); };
  const regexAllowed = () => {
    const last = tokens.at(-1);
    if (!last) return true;
    if (last.type === 'punct') return last.value !== ')' && last.value !== ']';
    return last.type === 'word' && BEFORE_REGEX.has(last.value);
  };
  /**
   * After a closing bracket, `++` or `--`, a `/` may divide or open a regular expression. The two
   * readings differ only where the rest of the line could open a string or a comment.
   */
  const ambiguous = () => {
    const last = tokens.at(-1);
    if (last?.type !== 'punct' || !')]}+-'.includes(last.value)) return false;
    if ('+-'.includes(last.value) && tokens.at(-2)?.value !== last.value) return false;
    const end = source.indexOf('\n', at);
    return /["'`/]/.test(source.slice(at + 1, end < 0 ? source.length : end));
  };
  const quoted = quote => {
    let value = '';
    for (at += 1; at < source.length; at += 1) {
      const character = source[at];
      if (character === quote) { at += 1; return value; }
      if (character === '\n') fail();
      // An escape in a module name is doubt enough: it is kept, so that the name resolves to nothing.
      if (character === '\\') { value += character; at += 1; }
      value += source[at];
    }
    return fail();
  };
  const template = () => {
    let value = '';
    let plain = true;
    const token = { type: 'template', value: '' };
    tokens.push(token);
    for (at += 1; at < source.length; at += 1) {
      if (source[at] === '`') {
        at += 1;
        Object.assign(token, plain ? { type: 'string', value } : {});
        return;
      }
      if (source[at] === '\\') { value += source.slice(at, at + 2); at += 1; continue; }
      if (source[at] === '$' && source[at + 1] === '{') {
        plain = false;
        at += 2;
        code(true);
        at -= 1;
        continue;
      }
      value += source[at];
    }
    fail();
  };
  const regex = () => {
    let inClass = false;
    for (at += 1; at < source.length; at += 1) {
      const character = source[at];
      if (character === '\n') fail();
      if (character === '\\') at += 1;
      else if (character === '[') inClass = true;
      else if (character === ']') inClass = false;
      else if (character === '/' && !inClass) {
        at += 1;
        tokens.push({ type: 'regex', value: '' });
        return;
      }
    }
    fail();
  };
  /** Reads to the end, or, inside `${`, past the brace that closes it. */
  function code(nested) {
    let depth = 0;
    while (at < source.length) {
      const character = source[at];
      const next = source[at + 1];
      if (/\s/.test(character)) at += 1;
      else if (character === '/' && next === '/') {
        const end = source.indexOf('\n', at);
        at = end < 0 ? source.length : end;
      } else if (character === '/' && next === '*') {
        const end = source.indexOf('*/', at + 2);
        if (end < 0) fail();
        at = end + 2;
      } else if (character === '"' || character === "'") tokens.push({ type: 'string', value: quoted(character) });
      else if (character === '`') template();
      else if (character === '/' && ambiguous()) fail();
      else if (character === '/' && regexAllowed()) regex();
      else if (WORD.test(character)) {
        const start = at;
        while (at < source.length && WORD.test(source[at])) at += 1;
        tokens.push({ type: 'word', value: source.slice(start, at) });
      } else {
        at += 1;
        if (character === '{') depth += 1;
        if (character === '}') {
          if (nested && depth === 0) return;
          depth -= 1;
        }
        tokens.push({ type: 'punct', value: character });
      }
    }
    if (nested) fail();
  }
  if (source.startsWith('#!')) at = Math.max(source.indexOf('\n'), 0);
  code(false);
  return tokens;
}

/** The module names a script loads; throws Unreadable where one cannot be named. */
function specifiers(source, snapshot) {
  const tokens = scriptTokens(source);
  const found = [];
  const fail = () => { throw new Unreadable(); };
  const is = (index, value) => tokens[index]?.type === 'punct' && tokens[index].value === value;
  const name = index => tokens[index]?.type === 'string' ? tokens[index].value : null;
  const argument = index => {
    if (!is(index, '(') || name(index + 1) === null || !(is(index + 2, ')') || is(index + 2, ','))) fail();
    found.push(name(index + 1));
  };
  /** `{ a, b as c } from 'x'`: the name after `from`, or what stopped the clause. */
  const clause = start => {
    for (let index = start; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.type === 'word' && token.value === 'from' && name(index + 1) !== null) return found.push(name(index + 1));
      if (token.type === 'punct' && !'{},*'.includes(token.value)) return token.value;
    }
    return null;
  };
  tokens.forEach((token, index) => {
    if (token.type !== 'word') return;
    const word = token.value;
    if (LOADERS.has(word) || (word === 'Function' && is(index + 1, '('))) fail();
    if (HOLDERS.has(word) && is(index + 1, '[')) fail();
    if (word === 'binding' && is(index - 1, '.') && tokens[index - 2]?.value === 'process') fail();
    if (word === 'toMatchSnapshot') snapshot();
    if (word === 'require') argument(index + 1);
    else if (word === 'import') {
      if (name(index + 1) !== null) found.push(name(index + 1));
      else if (is(index + 1, '(')) argument(index + 1);
      else if (is(index + 1, '.')) fail();
      else {
        const end = clause(index + 1);
        // `import x = require('y')` is read at its `require`.
        if (typeof end !== 'number' && end !== '=') fail();
      }
    } else if (word === 'export') {
      const start = tokens[index + 1]?.value === 'type' ? index + 2 : index + 1;
      if (is(start, '*') || is(start, '{')) clause(start);
    } else if (MOCKS.has(word) && is(index - 1, '.') && ['vi', 'jest'].includes(tokens[index - 2]?.value)) {
      argument(index + 1);
      // A mock without a factory takes its stand-in from a folder found by name.
      if ((word === 'mock' || word === 'doMock') && is(index + 3, ')')) fail();
    }
  });
  return found;
}

const isFile = file => existsSync(file) && statSync(file).isFile();
const segments = file => file.split(path.sep);

/** The path inside the worktree, or null for a file outside it or behind a link. */
function inside(root, file) {
  const relative = path.relative(root, file);
  if (relative === '' || segments(relative)[0] === '..' || path.isAbsolute(relative)) return null;
  return realpathSync(file) === file ? relative : null;
}

/** An installed package is covered by the toolchain; one that is linked source is not. */
function installed(root, from, specifier) {
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1);
  for (let folder = from; ; folder = path.dirname(folder)) {
    const candidate = path.join(folder, 'node_modules', ...name);
    if (existsSync(candidate)) return segments(realpathSync(candidate)).includes('node_modules');
    if (folder === path.dirname(folder)) return false;
  }
}

/** The repository file a relative module name leads to. */
export function resolveModule(root, from, specifier) {
  if (/[?#\\]/.test(specifier)) return null;
  const target = path.resolve(from, specifier);
  const extension = path.extname(target);
  const candidates = [target,
    ...(WRITTEN_AS[extension] ?? []).map(other => target.slice(0, -extension.length) + other),
    ...EXTENSIONS.map(other => target + other)];
  let file = candidates.find(isFile);
  if (!file && !existsSync(path.join(target, 'package.json'))) file = EXTENSIONS.map(other => path.join(target, `index${other}`)).find(isFile);
  return file && !segments(path.relative(root, file)).includes('node_modules') ? inside(root, file) : null;
}

/** `entries` are repository paths. The answer is every repository file they reach, or null. */
export function dependencyMap({ worktree, entries }) {
  const root = realpathSync(absolute(worktree, 'dependencyMap: worktree'));
  demand(Array.isArray(entries) && entries.length > 0 && entries.every(entry => typeof entry === 'string' && entry !== ''),
    'dependencyMap: entries must be repository paths');
  if (entries.some(entry => !SCRIPT.test(entry) && !LEAF.test(entry)) || !entries.some(entry => SCRIPT.test(entry))) return null;
  const found = new Set();
  const queue = [];
  const add = relative => {
    if (relative === null) throw new Unreadable();
    if (!found.has(relative)) { found.add(relative); queue.push(relative); }
  };
  try {
    for (const entry of entries) add(isFile(path.join(root, entry)) ? inside(root, path.join(root, entry)) : null);
    while (queue.length > 0) {
      const relative = queue.pop();
      if (LEAF.test(relative)) continue;
      if (!SCRIPT.test(relative)) return null;
      const file = path.join(root, relative);
      // Listed whether it is there or not: one that appears changes what the check does.
      const snapshot = () => found.add(path.join(path.dirname(relative), '__snapshots__', `${path.basename(relative)}.snap`));
      for (const specifier of specifiers(readFileSync(file, 'utf8'), snapshot)) {
        const parts = specifier.replace(/^node:/, '').split('/');
        if (OPEN_ENDED.has(parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/'))) return null;
        if (/^\.{1,2}(\/|$)/.test(specifier)) add(resolveModule(root, path.dirname(file), specifier));
        else if (!isBuiltin(specifier) && !installed(root, path.dirname(file), specifier)) return null;
      }
    }
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
  return [...found].map(file => segments(file).join('/')).sort();
}
