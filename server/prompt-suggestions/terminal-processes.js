// What runs in one tmux pane of this machine: its own processes, their arguments and open files. A
// command that fails, is late or prints something else throws. Only output that says so means "gone".
import { execFile } from 'node:child_process';
import path from 'node:path';

const TIMEOUT_MS = 3000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const PANE_FIELDS = ['pane_id', 'pane_dead', 'pane_pid', 'pane_tty', 'socket_path', 'pane_current_path'];
const PS_COLUMNS = 'pid=,ppid=,tty=,stat=,lstart=,args=';
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s*(.*)$/;

// ps puts a space between arguments and shows none within them. These words cannot be part of a longer text.
const INTERPRETER = /^(?:node|bun|python(?:\d+(?:\.\d+)?)?|sh|bash|zsh)$/i;
const CONVERSATION = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ses_[A-Za-z0-9]+)$/i;
const SUBCOMMANDS = new Set(['resume', 'fork', 'exec', 'chat']);
const PLAIN_VALUES = new Set(['--model', '-m', '--effort', '--permission-mode', '--profile', '--sandbox', '--ask-for-approval', '-a', '--agent', '-c', '--chat-history-file']);

const isPid = value => Number.isSafeInteger(value) && value > 0;
const isAbsolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

/** A command failed, was late or printed something unexpected. Its output and arguments are not quoted. */
export class TerminalProcessesError extends Error {
  constructor(message) {
    super(`terminal processes: ${message}`);
    this.name = 'TerminalProcessesError';
  }
}

function requireInput(field, valid) {
  if (!valid) throw new TypeError(`terminal processes: invalid ${field}`);
}

function requireOutput(tool, field, valid) {
  if (!valid) throw new TerminalProcessesError(`${tool} answered an invalid ${field}`);
}

/** Runs one command without a shell; rejects with the error of `execFile`, its `stdout` and `stderr` included. */
export function runReadOnly(command, args, { timeoutMs = TIMEOUT_MS } = {}) {
  // English dates in UTC, and paths and arguments as they are, whatever CodeDeck was started with.
  const env = { ...process.env, LC_ALL: '', LANG: 'C', LC_TIME: 'C', LC_MESSAGES: 'C', LC_CTYPE: 'UTF-8', TZ: 'UTC' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE']) delete env[name];
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(stdout);
    });
  });
}

/** `{ argv }`, or the program alone with `partial` when a text among the arguments cannot be told from arguments. */
function readArguments(command) {
  const words = command.trimEnd().split(' ');
  const program = INTERPRETER.test(path.basename(words[0])) && words.length > 1 && !words[1].startsWith('-') ? 2 : 1;
  for (let index = program; index < words.length; index += 1) {
    const word = words[index];
    if (word.includes('\\')) return { argv: words.slice(0, program), partial: true };
    if (CONVERSATION.test(word) || SUBCOMMANDS.has(word)) continue;
    const [name, value] = word.split(/=(.*)/s);
    const next = words[index + 1];
    const takesNext = value === undefined && next !== undefined && !next.startsWith('-') && !CONVERSATION.test(next) && !SUBCOMMANDS.has(next);
    const known = /^--?[A-Za-z]/.test(name) && ((value === undefined && !takesNext) || PLAIN_VALUES.has(name) || (value !== undefined && CONVERSATION.test(value)));
    if (!known || (takesNext && (next === '' || next.includes('\\')))) return { argv: words.slice(0, program), partial: true };
    if (takesNext) index += 1;
  }
  return { argv: words };
}

function readRow(line, index) {
  const found = PS_ROW.exec(line);
  requireOutput('ps', `line ${index + 1}`, found !== null);
  const [, pid, parent, tty, stat, started, command] = found;
  const startedAt = Date.parse(`${started} UTC`);
  requireOutput('ps', 'pid', isPid(Number(pid)));
  requireOutput('ps', 'start time', Number.isFinite(startedAt));
  return { pid: Number(pid), parent: Number(parent), tty, zombie: stat.startsWith('Z'), startedAt, command };
}

function readPane(paneId, stdout) {
  // A pane whose window is linked to several sessions is listed once for each.
  const lines = [...new Set(stdout.replace(/\n$/, '').split('\n'))];
  requireOutput('tmux', 'number of lines', lines.length === 1);
  if (lines[0] === '') return null;
  const fields = lines[0].split('\t');
  requireOutput('tmux', 'number of fields', fields.length >= PANE_FIELDS.length);
  // The folder is last: it could itself hold a tab.
  const [id, dead, pid, tty, tmuxSocketPath] = fields;
  const cwd = fields.slice(PANE_FIELDS.length - 1).join('\t');
  requireOutput('tmux', 'pane_id', id === paneId);
  requireOutput('tmux', 'pane_dead', dead === '0' || dead === '1');
  if (dead === '1') return null;
  requireOutput('tmux', 'pane_pid', /^\d+$/.test(pid) && isPid(Number(pid)));
  requireOutput('tmux', 'pane_tty', /^\/dev\/\S+$/.test(tty));
  requireOutput('tmux', 'socket_path', isAbsolute(tmuxSocketPath));
  requireOutput('tmux', 'pane_current_path', isAbsolute(cwd));
  return { pid: Number(pid), tty: tty.slice('/dev/'.length), tmuxSocketPath, cwd };
}

/** The process `pid` and all that come from it. */
function treeOf(rows, pid) {
  const tree = rows.filter(row => row.pid === pid);
  const known = new Set(tree.map(row => row.pid));
  // An array grows while it is walked, so children of children are reached.
  for (const { pid: parent } of tree) {
    for (const row of rows) if (row.parent === parent && !known.has(row.pid)) { known.add(row.pid); tree.push(row); }
  }
  return tree;
}

function isAider(command) {
  const names = command.split(' ').map(word => path.basename(word));
  return names[0] === 'aider' || (/^python/i.test(names[0]) && names.includes('aider'));
}

const holds = (folder, other) => other === folder || other.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
/** Whether an Aider may write a history file other than the one of its folder. */
const namesHistory = ({ command }) => {
  const { argv, partial = false } = readArguments(command);
  return partial || argv.some(arg => /^--chat-history-file(?:=|$)/.test(arg));
};

/** `run(command, args)` answers what a command printed and rejects like `runReadOnly`. Every method only reads. */
export function createTerminalProcesses({ run = runReadOnly } = {}) {
  requireInput('run', typeof run === 'function');

  /** The output, or what `expected(error)` makes of a command that ended by itself with a failure. */
  async function ask(tool, command, args, expected = () => undefined) {
    let stdout;
    try {
      stdout = await run(command, args);
    } catch (error) {
      const ended = Number.isInteger(error?.code) && error.killed !== true;
      const answer = ended ? expected(error) : undefined;
      if (answer === undefined) throw new TerminalProcessesError(`${tool} ${ended ? 'failed' : 'could not be run in time'}`);
      return answer;
    }
    requireOutput(tool, 'output', typeof stdout === 'string');
    return stdout;
  }

  async function listProcesses() {
    const stdout = await ask('ps', '/bin/ps', ['-axww', '-o', PS_COLUMNS]);
    return stdout.split('\n').filter(line => line.trim() !== '').map(readRow).filter(({ zombie }) => !zombie);
  }

  /** The paths a process holds open, or null when it is gone. */
  async function openFiles(pid, only = []) {
    requireInput('pid', isPid(pid));
    // lsof ends with 1 and says nothing when there is no such process.
    const stdout = await ask('lsof', '/usr/sbin/lsof', ['-w', '-a', '-p', String(pid), ...only, '-Fn'],
      error => (error.code === 1 && error.stdout === '' && error.stderr === '' ? null : undefined));
    if (stdout === null) return null;
    const lines = stdout.split('\n');
    requireOutput('lsof', 'process', lines[0] === `p${pid}`);
    return lines.filter(line => line.startsWith('n/')).map(line => line.slice(1));
  }

  return {
    /**
     * `{ cwd, tmuxSocketPath, processes: [{ pid, argv, startedAt }] }`, or null when the pane or its
     * process is gone. Only processes that come from the pane and are on its terminal. `partial: true`
     * marks one of which only the program is given, because its arguments could not be told apart.
     */
    async look(paneId) {
      requireInput('paneId', typeof paneId === 'string' && /^%\d+$/.test(paneId));
      // -u: without a UTF-8 locale tmux prints a tab and any other script as `_`.
      const format = PANE_FIELDS.map(field => `#{${field}}`).join('\t');
      const pane = readPane(paneId, await ask('tmux', 'tmux', ['-u', 'list-panes', '-a', '-f', `#{==:#{pane_id},${paneId}}`, '-F', format]));
      if (pane === null) return null;
      const tree = treeOf(await listProcesses(), pane.pid);
      if (tree.length === 0) return null;
      const processes = tree.filter(({ tty }) => tty === pane.tty)
        .map(({ pid, startedAt, command }) => ({ pid, startedAt, ...readArguments(command) }));
      return { cwd: pane.cwd, tmuxSocketPath: pane.tmuxSocketPath, processes };
    },

    openFiles: pid => openFiles(pid),

    /** Whether an Aider outside `pids` may write the history file of the Aider in `cwd`. Unknown counts as yes. */
    async sharesAiderHistory({ cwd, pids } = {}) {
      requireInput('cwd', isAbsolute(cwd));
      requireInput('pids', Array.isArray(pids) && pids.every(isPid));
      const aiders = (await listProcesses()).filter(({ command }) => isAider(command));
      const others = aiders.filter(({ pid }) => !pids.includes(pid));
      if (others.length === 0) return false;
      if (aiders.some(namesHistory)) return true;
      for (const { pid } of others) {
        const [folder] = await openFiles(pid, ['-d', 'cwd']) ?? [];
        // Aider writes at the root of the repository, which may be a folder above its own.
        if (folder === undefined || holds(folder, cwd) || holds(cwd, folder)) return true;
      }
      return false;
    },

    /** The top level of the Git worktree a folder is in, or the folder itself outside one. */
    async findRoot(folder) {
      requireInput('folder', isAbsolute(folder));
      const outside = ({ code, stderr }) => (code === 128 && /not a git repository|must be run in a work tree/.test(stderr) ? `${folder}\n` : undefined);
      const root = (await ask('git', 'git', ['-C', folder, 'rev-parse', '--show-toplevel'], outside)).replace(/\n$/, '');
      requireOutput('git', 'top level', isAbsolute(root));
      return root;
    },
  };
}
