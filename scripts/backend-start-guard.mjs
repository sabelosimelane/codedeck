#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook for Bash: refuses a command that starts the backend in the foreground.
 * CLAUDE.md says to start it with `./server.sh start`. The deny rules in `.claude/settings.json` only
 * match `node server/index.js` as typed; this catches the other spellings: flags before the script
 * (`node --watch index.js`), a `cd` first, an environment prefix or wrapper, `bash -c`, and the
 * `dev` script of `server/package.json`, which is `node --watch index.js`.
 * Wired in `.claude/settings.json`; reads the hook's JSON on stdin and answers on stdout.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
const HEREDOC = /(?<!<)<<(?!<)(?<dash>-?)\s*(?:'(?<single>\w+)'|"(?<double>\w+)"|\\?(?<bare>\w+))/g;
const SHELL_COMMAND_FLAG = /^-[a-z]*c$/;
const MAX_SHELL_DEPTH = 3;

/** Words a command may start with that are not the program: shell keywords and grouping. */
const PREFIX_WORDS = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);
/** Programs that run the command that follows them. */
const WRAPPERS = new Set(['env', 'exec', 'command', 'nohup', 'time', 'timeout', 'nice', 'caffeinate', 'setsid', 'stdbuf']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
/** Node options whose value is the next word, so that word is not the script. */
const NODE_VALUE_OPTIONS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
  '--watch-path', '-C', '--conditions', '--inspect-port', '--title', '--input-type', '-e', '--eval', '-p', '--print',
]);
/** Node options that read the script without running it. */
const NODE_NO_RUN_OPTIONS = new Set(['-c', '--check']);
const NPM_RUN = new Set(['run', 'run-script', 'rum', 'urn']);
/** The script of `server/package.json` that runs `node --watch index.js`. */
const BACKEND_NPM_SCRIPT = 'dev';
const BACKEND_PACKAGE_NAME = 'codedeck-server';

function findHeredocEnd(lines, from, word, stripTabs) {
  for (let i = from; i < lines.length; i += 1) {
    if ((stripTabs ? lines[i].replace(/^\t+/, '') : lines[i]) === word) return i;
  }
  return -1;
}

/** The command without the bodies of its here-documents, which are data and not commands. */
export function stripHeredocBodies(text) {
  if (typeof text !== 'string') throw new TypeError('stripHeredocBodies: the command must be a string');
  const lines = text.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    kept.push(lines[i]);
    let last = i;
    for (const match of lines[i].matchAll(HEREDOC)) {
      const { dash, single, double, bare } = match.groups;
      const end = findHeredocEnd(lines, last + 1, single ?? double ?? bare, dash === '-');
      if (end === -1) break; // no closing line: not a here-document after all
      last = end;
    }
    i = last;
  }
  return kept.join('\n');
}

/**
 * The simple commands of a shell command line, each as its list of words with the quotes removed.
 * Splits at `;`, `&`, `&&`, `|`, `||`, new lines, parentheses and backticks; skips comments.
 * Quoted text stays one word, so a command that is only mentioned in a string is never a program.
 */
export function splitCommands(text) {
  if (typeof text !== 'string') throw new TypeError('splitCommands: the command must be a string');
  const commands = [];
  let words = [];
  let word = null;
  const add = value => { word = (word ?? '') + value; };
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\\') {
      if (next !== undefined && next !== '\n') add(next); // a backslash before a new line joins the lines
      i += 2;
    } else if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      const end = close === -1 ? text.length : close;
      add(text.slice(i + 1, end));
      i = end + 1;
    } else if (ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) j += 1;
        value += text[j];
        j += 1;
      }
      add(value);
      i = j + 1;
    } else if (ch === '#' && word === null) {
      const newline = text.indexOf('\n', i);
      i = newline === -1 ? text.length : newline;
    } else if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || ch === '`') {
      endCommand();
      i += 1;
    } else if (ch === '|') {
      endCommand();
      i += next === '|' || next === '&' ? 2 : 1;
    } else if (ch === '&') {
      const previous = text[i - 1];
      if (previous === '>' || previous === '<' || next === '>') { // part of a redirection: 2>&1, &>file
        add(ch);
        i += 1;
      } else {
        endCommand();
        i += next === '&' ? 2 : 1;
      }
    } else if (ch === ' ' || ch === '\t') {
      endWord();
      i += 1;
    } else {
      add(ch);
      i += 1;
    }
  }
  endCommand();
  return commands;
}

/** The words from the program on: without shell keywords, `NAME=value` prefixes and wrappers such as `env` or `nohup`. */
function fromProgram(words) {
  let rest = words;
  while (rest.length > 0) {
    const head = rest[0];
    if (PREFIX_WORDS.has(head) || ASSIGNMENT.test(head)) {
      rest = rest.slice(1);
    } else if (WRAPPERS.has(path.basename(head))) {
      rest = rest.slice(1);
      while (rest.length > 0 && (rest[0].startsWith('-') || DURATION.test(rest[0]) || ASSIGNMENT.test(rest[0]))) rest = rest.slice(1);
    } else {
      break;
    }
  }
  return rest;
}

/** The script a `node` command runs, or null when it runs none (`-e`, `--check`, no script). */
function nodeScript(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') return args[i + 1] ?? null;
    if (!arg.startsWith('-')) return arg;
    if (NODE_NO_RUN_OPTIONS.has(arg)) return null;
    if (NODE_VALUE_OPTIONS.has(arg)) i += 1;
  }
  return null;
}

function isBackendEntry(resolved, serverDir) {
  return resolved === serverDir || resolved === path.join(serverDir, 'index.js') || resolved === path.join(serverDir, 'index');
}

/** Whether an `npm` command runs the backend's `dev` script: in `server/`, by `--prefix` or by workspace. */
function npmRunsBackend(args, dir, serverDir) {
  let target = dir;
  let workspace = null;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') break;
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (name === '--prefix' || name === '-w' || name === '--workspace') {
      const value = equals === -1 ? args[i += 1] : arg.slice(equals + 1);
      if (value === undefined) continue;
      if (name === '--prefix') target = path.resolve(dir, value);
      else workspace = value;
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }
  if (!NPM_RUN.has(positional[0]) || positional[1] !== BACKEND_NPM_SCRIPT) return false;
  if (workspace !== null) return workspace === BACKEND_PACKAGE_NAME || path.resolve(dir, workspace) === serverDir;
  return target === serverDir;
}

/**
 * The simple command in `command` that would start the backend in the foreground, or null.
 * `cwd` is where the command line starts; a `cd` in it moves the commands after it.
 * `projectDir` is the checkout whose `server/index.js` is the backend.
 */
export function findDirectBackendStart(command, { cwd, projectDir }, depth = 0) {
  if (typeof command !== 'string') throw new TypeError('findDirectBackendStart: command must be a string');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new TypeError('findDirectBackendStart: cwd must be an absolute path');
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) throw new TypeError('findDirectBackendStart: projectDir must be an absolute path');
  const serverDir = path.join(projectDir, 'server');
  let dir = cwd;
  for (const words of splitCommands(stripHeredocBodies(command))) {
    const [head, ...args] = fromProgram(words);
    if (head === undefined) continue;
    const program = path.basename(head);
    if (program === 'cd' || program === 'pushd') {
      const target = args.find(arg => !arg.startsWith('-'));
      if (target !== undefined) dir = path.resolve(dir, target);
    } else if (SHELLS.has(program)) {
      const flag = args.findIndex(arg => SHELL_COMMAND_FLAG.test(arg));
      const script = flag === -1 ? undefined : args[flag + 1];
      if (script !== undefined && depth < MAX_SHELL_DEPTH) {
        const inner = findDirectBackendStart(script, { cwd: dir, projectDir }, depth + 1);
        if (inner !== null) return inner;
      }
    } else if (program === 'node' || program === 'nodejs') {
      const script = nodeScript(args);
      if (script !== null && isBackendEntry(path.resolve(dir, script), serverDir)) return words.join(' ');
    } else if (program === 'npm') {
      if (npmRunsBackend(args, dir, serverDir)) return words.join(' ');
    }
  }
  return null;
}

/** The answer that makes Claude Code refuse the tool call and tells the agent what to run instead. */
export function denial(found) {
  if (typeof found !== 'string' || !found) throw new TypeError('denial: the refused command must be a non-empty string');
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Refused: \`${found}\` starts the CodeDeck backend in the foreground, which blocks the terminal. Start it with \`./server.sh start\` (see CLAUDE.md); \`./server.sh logs\` shows its output.`,
    },
  };
}

const real = dir => (existsSync(dir) ? realpathSync(dir) : dir);

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input?.tool_input?.command;
  if (input?.tool_name !== 'Bash' || typeof command !== 'string') return;
  const projectDir = real(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? real(input.cwd) : projectDir;
  const found = findDirectBackendStart(command, { cwd, projectDir });
  if (found !== null) process.stdout.write(`${JSON.stringify(denial(found))}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    // Exit code 1 is a non-blocking hook error: Claude Code reports it and the command still runs.
    process.stderr.write(`backend-start-guard: could not check the command: ${err?.message || err}\n`);
    process.exitCode = 1;
  }
}
