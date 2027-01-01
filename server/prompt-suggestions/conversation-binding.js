// Which conversation the agent in one pane runs, from evidence that belongs to that very process or
// pane: what it was started with, what it recorded about itself, the files it holds open. A folder, a
// title, the newest file or an idle screen is never evidence, and two candidates are none.
//
// Cursor, OpenCode and Kiro are known by their command line only: one started without an
// id is not found, and one that switched conversation by itself is still taken for the one it opened.
import { isCodexLog, sharedCodex } from './shared-codex.js';
import path from 'node:path';
import { UUID } from '../agent-history/index.js';

const OPENCODE_ID = /^ses_[A-Za-z0-9]+$/;
const INTERPRETER = /^(?:node|bun|python(?:\d+(?:\.\d+)?)?)$/i;
const CLAUDE_INTERACTIVE = new Set(['cli', 'claude-desktop']);
const ROLLOUT = /^rollout-.*\.jsonl$/;
const AGY_LOG = /^cli-.*\.log$/;
// What Antigravity logs each time it puts a conversation on screen, and when it makes one.
const AGY_SHOWN = /^[IWE]\d{4} \S+ +\d+ \S+\] (Created|Streaming) conversation ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?: |$)/;
const AIDER_START = /^# aider chat started at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*$/;
// A live session is among the last ones written; the others are not read.
const MUSE_FILES = 64;
const FIRST_LINE_LIMIT = 4 * 1024 * 1024;

const flag = (names, origin = 'resume') => ({ names, origin });
const PROVIDERS = {
  claude: { command: /^claude$/, folder: 'claude-code', flags: [flag(['--resume', '-r']), flag(['--session-id'], 'start')], fork: '--fork-session' },
  codex: { command: /^codex$/, resume: true },
  cursor: { command: /^(?:agent|cursor-agent)$/, folder: 'cursor-agent', flags: [flag(['--resume'])] },
  agy: { command: /^agy$/, flags: [flag(['--conversation'])] },
  opencode: { command: /^opencode$/, flags: [flag(['--session', '-s'])], fork: '--fork', id: OPENCODE_ID },
  muse: { command: /^muse(?:-bin-.*)?$/, resume: true },
  kiro: { command: /^kiro(?:-cli(?:-chat)?)?$/, flags: [flag(['--resume-id'])] },
  aider: { command: /^aider$/ },
};

const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
const uuid = value => typeof value === 'string' && UUID.test(value);
const textOrNull = value => value === null || (typeof value === 'string' && value !== '');

function requireField(source, field, valid) {
  if (!valid) throw new Error(`${source}: invalid ${field}`);
}

function requireInput(input, deps) {
  const source = 'conversation binding';
  requireField(source, 'input', input !== null && typeof input === 'object');
  const fields = ['provider', 'cwd', 'paneId', 'tmuxSocketPath', 'processes', 'sharedHistory'];
  for (const field of Object.keys(input)) requireField(source, field, fields.includes(field));
  requireField(source, 'provider', Object.hasOwn(PROVIDERS, input.provider));
  requireField(source, 'cwd', absolute(input.cwd));
  requireField(source, 'paneId', typeof input.paneId === 'string' && /^%\d+$/.test(input.paneId));
  requireField(source, 'tmuxSocketPath', absolute(input.tmuxSocketPath));
  requireField(source, 'processes', Array.isArray(input.processes));
  input.processes.forEach((entry, index) => {
    requireField(source, `processes[${index}].pid`, Number.isSafeInteger(entry?.pid) && entry.pid > 0);
    requireField(source, `processes[${index}].argv`, Array.isArray(entry.argv) && entry.argv.length > 0 && entry.argv.every(arg => typeof arg === 'string'));
  });
  requireField(source, 'sharedHistory', input.provider === 'aider' ? typeof input.sharedHistory === 'boolean' : input.sharedHistory === undefined);
  requireField(source, 'home', absolute(deps?.home));
  requireField(source, 'fs', typeof deps.fs?.readFileSync === 'function');
  requireField(source, 'openFiles', typeof deps.openFiles === 'function');
  requireField(source, 'asked', deps.asked === undefined || deps.asked instanceof Map);
}

/** The arguments of the agent CLI, or null when this process is another program. */
function agentArgs({ command, folder }, argv) {
  if (command.test(path.basename(argv[0]))) return argv.slice(1);
  if (!INTERPRETER.test(path.basename(argv[0])) || argv.length < 2) return null;
  const script = argv[1];
  return command.test(path.basename(script)) || (folder && script.split('/').includes(folder)) ? argv.slice(2) : null;
}

function flagValues(args, names) {
  const values = [];
  args.forEach((arg, index) => {
    if (names.includes(arg)) values.push(args[index + 1]);
    else for (const name of names) if (name.startsWith('--') && arg.startsWith(`${name}=`)) values.push(arg.slice(name.length + 1));
  });
  return values;
}

/** `[{ conversationId, origin }]` for the ids one command line gives. */
function idsInArgs({ flags = [], resume = false, fork, id = UUID }, all) {
  const end = all.indexOf('--');
  const args = end < 0 ? all : all.slice(0, end);
  if (resume) {
    const at = args.indexOf('resume');
    if (at < 0 || args.slice(0, at).includes('exec') || args.includes('--last')) return [];
    const found = args.slice(at + 1).find(arg => id.test(arg));
    return found ? [{ conversationId: found, origin: 'resume' }] : [];
  }
  const forked = fork !== undefined && args.includes(fork);
  return flags.flatMap(({ names, origin }) => (forked && origin === 'resume' ? [] : flagValues(args, names)
    .filter(value => typeof value === 'string' && id.test(value)).map(conversationId => ({ conversationId, origin }))));
}

/** The one conversation all candidates name, or null. */
function only(candidates) {
  return new Set(candidates.map(({ conversationId }) => conversationId)).size === 1 ? candidates[0] : null;
}

/** Every process of the agent has to give the id: one without it may be the real one. */
function fromCommandLines(spec, agents) {
  const found = agents.map(({ args }) => idsInArgs(spec, args));
  return found.some(ids => ids.length === 0) ? null : only(found.flat());
}

/** What a process recorded says which conversation; its command line only whether that one was resumed. */
function recorded(spec, agents, ids) {
  const found = only(ids.map(conversationId => ({ conversationId })));
  if (!found) return null;
  const resumed = agents.some(({ args }) => idsInArgs(spec, args).some(({ conversationId, origin }) => origin === 'resume' && conversationId === found.conversationId));
  return { conversationId: found.conversationId, origin: resumed ? 'resume' : 'start' };
}

function parse(text, source) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${source}: invalid JSON`); }
  if (value === null || typeof value !== 'object') throw new Error(`${source}: invalid record`);
  return value;
}

function claude(spec, agents, { cwd }, { home, fs }) {
  const sessions = [];
  let records = 0;
  for (const { pid } of agents) {
    const file = path.join(home, '.claude/sessions', `${pid}.json`);
    if (!fs.existsSync(file)) continue;
    const row = parse(fs.readFileSync(file, 'utf8'), file);
    requireField(file, 'pid', row.pid === pid);
    requireField(file, 'sessionId', uuid(row.sessionId));
    requireField(file, 'cwd', absolute(row.cwd));
    requireField(file, 'entrypoint', row.entrypoint === undefined || typeof row.entrypoint === 'string');
    // A headless Claude that the agent itself started.
    if (row.entrypoint !== undefined && !CLAUDE_INTERACTIVE.has(row.entrypoint)) continue;
    records += 1;
    sessions.push(row);
  }
  if (records === 0) return fromCommandLines(spec, agents);
  return sessions.every(row => row.cwd === cwd) ? recorded(spec, agents, sessions.map(row => row.sessionId)) : null;
}

/** The first line of a file, or null while it is still being written. It holds the whole system prompt. */
function firstLine(fs, file) {
  const handle = fs.openSync(file, 'r');
  try {
    const chunks = [];
    for (let size = 0; size < FIRST_LINE_LIMIT;) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = fs.readSync(handle, chunk, 0, chunk.length, size);
      if (read === 0) return null;
      const end = chunk.subarray(0, read).indexOf(10);
      chunks.push(chunk.subarray(0, end < 0 ? read : end));
      if (end >= 0) return Buffer.concat(chunks).toString('utf8');
      size += read;
    }
  } finally {
    fs.closeSync(handle);
  }
  throw new Error(`${file}:1: record is too long`);
}

async function openPaths(openFiles, pid) {
  const open = await openFiles(pid);
  if (!Array.isArray(open) || open.some(file => typeof file !== 'string')) throw new Error(`open files of process ${pid}: must be a list of paths`);
  return open;
}

async function codex(spec, agents, { cwd }, { home, fs, openFiles, screen, asked }) {
  const logs = new Set();
  const root = path.join(home, '.codex/sessions');
  const inside = `${fs.existsSync(root) ? fs.realpathSync(root) : root}/`;
  const files = new Set();
  for (const { pid } of agents) {
    for (const file of await openPaths(openFiles, pid)) {
      if (isCodexLog(home, file)) logs.add(file);
      if (ROLLOUT.test(path.basename(file)) && fs.existsSync(file) && fs.realpathSync(file).startsWith(inside)) files.add(fs.realpathSync(file));
    }
  }
  const threads = [];
  for (const file of files) {
    const line = firstLine(fs, file);
    if (line === null) return null;
    const source = `${file}:1`;
    const row = parse(line, source);
    requireField(source, 'type', row.type === 'session_meta');
    requireField(source, 'id', uuid(row.payload?.id));
    requireField(source, 'cwd', absolute(row.payload.cwd));
    requireField(source, 'source', typeof row.payload.source === 'string' || (row.payload.source !== null && typeof row.payload.source === 'object'));
    // A sub-agent thread has an object here; `exec` is a headless run the agent started.
    if (typeof row.payload.source === 'string' && row.payload.source !== 'exec') threads.push(row.payload);
  }
  if (threads.length === 0 && logs.size && screen !== undefined) {
    return logs.size === 1 ? sharedCodex({ fs, home, cwd, screen, file: [...logs][0], asked }) : null;
  }
  if (threads.length === 0) return fromCommandLines(spec, agents);
  return threads.every(thread => thread.cwd === cwd) ? recorded(spec, agents, threads.map(thread => thread.id)) : null;
}

/** The conversation an Antigravity log last put on screen, or null, and the ones made in it. */
function agyLog(fs, file) {
  const created = new Set();
  let shown = null;
  // The text after the last line end is a line still being written.
  for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
    const found = AGY_SHOWN.exec(line);
    if (found?.[1] === 'Created') created.add(found[2]);
    else if (found) shown = found[2];
  }
  return { shown, created };
}

/**
 * Antigravity holds the folder of every conversation it visited open, also after /clear or a switch,
 * and those of its sub-agents. Its own log says which of them is on screen; only a single one needs no log.
 */
async function agy(spec, agents, _input, { home, fs, openFiles }) {
  const folder = path.join(home, '.gemini/antigravity-cli');
  const root = fs.existsSync(folder) ? fs.realpathSync(folder) : folder;
  const found = [];
  let evidence = false;
  for (const { pid } of agents) {
    const held = new Set();
    const logs = new Set();
    for (const file of await openPaths(openFiles, pid)) {
      const [kind, name] = file.startsWith(`${root}/`) ? file.slice(root.length + 1).split('/') : [];
      if (kind === 'brain' && uuid(name)) held.add(name);
      if (kind === 'log' && AGY_LOG.test(name ?? '') && fs.existsSync(file)) logs.add(file);
    }
    if (held.size > 0) evidence = true;
    const { shown, created } = logs.size === 1 ? agyLog(fs, [...logs][0]) : { shown: null, created: new Set() };
    const conversationId = shown ?? (held.size === 1 ? [...held][0] : null);
    found.push(held.has(conversationId) ? { conversationId, origin: created.has(conversationId) ? 'start' : 'resume' } : null);
  }
  if (!evidence) return fromCommandLines(spec, agents);
  return found.includes(null) ? null : only(found);
}

/** The session files of Muse, last written first. */
function museFiles(fs, root) {
  let folders = [root];
  for (let depth = 0; depth < 4; depth += 1) {
    folders = folders.flatMap(folder => fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && (depth === 3 ? UUID : /^\d+$/).test(entry.name)).map(entry => path.join(folder, entry.name)));
  }
  return folders.map(folder => path.join(folder, 'session.jsonl')).filter(file => fs.existsSync(file))
    .map(file => ({ file, at: fs.statSync(file).mtimeMs })).sort((a, b) => b.at - a.at).slice(0, MUSE_FILES).map(({ file }) => file);
}

function museSession(fs, file, pids) {
  const text = fs.readFileSync(file, 'utf8');
  // Told apart before parsing: another session's damage is not this terminal's problem.
  if (!pids.some(pid => new RegExp(String.raw`\\?"pid\\?"\s*:\s*${pid}\b`).test(text))) return null;
  const session = { id: path.basename(path.dirname(file)), facts: null, ended: false, previous: null };
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index === lines.length - 1 || !/route_facts|session\.started|session\.end/.test(line)) return;
    const source = `${file}:${index + 1}`;
    const outer = parse(line, source);
    const records = Array.isArray(outer.children) ? outer.children.map(child => parse(child?.record_json, source)) : [outer];
    for (const { payload_type: type, payload } of records) {
      if (type === 'runtime.session.route_facts') {
        const facts = payload?.record;
        requireField(source, 'pid', Number.isSafeInteger(facts?.pid) && facts.pid > 0);
        requireField(source, 'cwd', absolute(facts.cwd));
        requireField(source, 'tmux_pane', textOrNull(facts.tmux_pane ?? null));
        requireField(source, 'tmux_socket_path', textOrNull(facts.tmux_socket_path ?? null));
        session.facts = facts;
        session.ended = false;
      } else if (type === 'session.end') session.ended = true;
      else if (type === 'session.started') {
        const previous = payload?.previous_session_stream ?? null;
        requireField(source, 'previous_session_stream', previous === null || typeof previous.id === 'string');
        session.previous = previous?.id ?? null;
      }
    }
  });
  return session;
}

function muse(spec, agents, { cwd, paneId, tmuxSocketPath }, { home, fs }) {
  const root = path.join(home, '.local/share/muse/sessions');
  const pids = agents.map(({ pid }) => pid);
  const sessions = (fs.existsSync(root) ? museFiles(fs, root) : []).map(file => museSession(fs, file, pids))
    .filter(session => session?.facts && pids.includes(session.facts.pid));
  if (sessions.length === 0) return fromCommandLines(spec, agents);
  // /clear goes on in a new session that names the one before it.
  const left = new Set(sessions.map(session => session.previous));
  const live = sessions.filter(({ id, facts, ended }) => !ended && !left.has(id) && facts.cwd === cwd && facts.tmux_pane === paneId && facts.tmux_socket_path === tmuxSocketPath);
  return recorded(spec, agents, live.map(({ id }) => id));
}

function repositoryRoot(fs, cwd) {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, '.git'))) return folder;
    if (folder === path.dirname(folder)) return null;
  }
}

/** Aider has no ids: a conversation is one start line in its history file, `<file>#<start time>`. */
function aider(_spec, agents, { cwd, sharedHistory }, { fs }) {
  if (sharedHistory) return null;
  const named = new Set(agents.flatMap(({ args }) => flagValues(args, ['--chat-history-file'])));
  if (named.size > 1 || named.has(undefined)) return null;
  // Without the option Aider writes at the root of the repository, which must then be this folder.
  if (named.size === 0 && ![null, cwd].includes(repositoryRoot(fs, cwd))) return null;
  const file = path.resolve(cwd, [...named][0] ?? '.aider.chat.history.md');
  if (!fs.existsSync(file)) return null;
  const start = fs.readFileSync(file, 'utf8').split('\n').findLast(line => AIDER_START.test(line));
  return start ? { conversationId: `${file}#${start.match(AIDER_START)[1]}`, origin: 'start' } : null;
}

/** Those of `processes` that are the agent CLI of a provider itself, not a shell or a tool. */
export function agentProcesses(provider, processes) {
  return processes.filter(({ argv }) => agentArgs(PROVIDERS[provider], argv) !== null);
}

const FINDERS = { claude, codex, agy, muse, aider };

/**
 * `{ conversationId, origin: 'start'|'resume' }`, or null when nothing ties one conversation to this
 * pane, `{ pending: true }` when a shared Codex terminal has not rendered a reply yet, or `{ unchanged: true }` when a shared Codex terminal rendered no reply after the one in `asked`. `processes` are the pane's own, as `{ pid, argv }`; `openFiles(pid)` answers the paths a process
 * holds open. For Aider `sharedHistory` says whether another live Aider writes the same history file.
 * A record that is not what its CLI writes throws, naming the file and the field.
 */
export async function findConversation(input, deps) {
  requireInput(input, deps);
  const spec = PROVIDERS[input.provider];
  const agents = input.processes.map(({ pid, argv }) => ({ pid, args: agentArgs(spec, argv) })).filter(({ args }) => args !== null);
  if (agents.length === 0) return null;
  return FINDERS[input.provider] ? FINDERS[input.provider](spec, agents, input, deps) : fromCommandLines(spec, agents);
}
