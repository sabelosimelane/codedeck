// The App in Chrome over real sockets: the terminal socket handler, the suggestion service, its
// SQLite, transcripts and advisor processes are the ones of the server's own bench. Invented here:
// the agent in the terminal (it reads what is typed, keeps a draft and draws itself again after a
// resize, as the CLIs do) and what the other routes of the App answer.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import express from 'express';
import { WebSocketServer } from 'ws';
import { agentScreen } from '../../../server/__tests__/helpers/driver-screens.js';
import { createSuggestionBench } from '../../../server/__tests__/helpers/suggestion-bench.js';
import { createPromptSuggestionsRouter } from '../../../server/routes/prompt-suggestions.js';
import { classifyTerminalExecution } from '../../../server/terminal-execution-classifier.js';
import { handleWsConnection } from '../../../server/ws-handler.js';

export const PASTE = text => `\x1b[200~${text}\x1b[201~`;
// How long an agent takes to draw itself again after its terminal got another size.
const REDRAW_MS = 30;

// How the agents that draw no working line of their own above the input show that they work.
const last = (rows, from, to) => { const at = rows.findLastIndex(row => row.includes(from)); return rows.with(at, rows[at].replace(from, to)); };
const WORKING = {
  cursor: { placeholder: 'Add a follow-up    ctrl+c to stop' },
  kiro: { placeholder: 'Kiro is working · 4s · Type to steer · Ctrl+S to queue' },
  agy: { status: '⣻  Generating...', change: rows => last(rows, '? for shortcuts', 'esc to cancel  ') },
  opencode: { change: rows => last(rows, 'Build · ', '🯦 esc interrupt · Build · ') },
  aider: { change: rows => rows.with(-1, 'Waiting for the model') },
};

/** The screen of an agent at work, which the real classifier has to take for one. */
function workingScreen(provider, command, options) {
  const { placeholder, status, change = rows => rows } = WORKING[provider] ?? {};
  const own = WORKING[provider] === undefined;
  const drawn = agentScreen(provider, { ...options, working: own, placeholder, transcript: status ? [...options.transcript, status] : options.transcript });
  const rows = change(drawn.rows);
  const { executionStatus } = classifyTerminalExecution({ paneCurrentCommand: command, paneDead: '0', snapshotText: rows.join('\n'), subagentPanes: [], quietSeconds: 0 });
  if (executionStatus !== 'running') throw new Error(`The working screen of ${provider} reads as ${executionStatus}`);
  return { ...drawn, rows };
}

/** One agent CLI: `received` is every byte it read, `submissions` every nonempty line it was sent. */
function inventAgent(terminal, provider) {
  Object.assign(terminal, { cols: 80, rows: 24 });
  const agent = { received: '', submissions: [], sizes: [], terminal };
  const viewers = new Set();
  let pasting = false;
  const screen = () => {
    const { command, transcript, draft, working, cols, rows } = terminal;
    const options = { transcript, draft: draft || null, width: cols, height: rows };
    return working && options.draft === null ? workingScreen(provider, command, options) : agentScreen(provider, options);
  };
  const picture = () => {
    const { rows, cursorRow, cursorColumn } = screen();
    return `\x1b[?2004h\x1b[H\x1b[2J${rows.join('\r\n')}\x1b[${cursorRow + 1};${cursorColumn + 1}H`;
  };
  // What the backend reads from the pane is what the agent drew last, not what it is about to draw.
  let drawn;
  agent.draw = () => {
    drawn = screen();
    for (const viewer of viewers) viewer(picture());
  };
  agent.enableSgrMouse = () => {
    for (const viewer of viewers) viewer('\x1b[?1003h\x1b[?1006h');
  };
  Object.defineProperty(terminal, 'screen', { get: () => drawn });
  Object.assign(terminal, { cols: 80, rows: 24 });

  agent.read = data => {
    agent.received += data;
    // Mouse reports arrive on stdin but do not add characters to the CLI's draft.
    for (const [part] of data.matchAll(/\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[20[01]~|\x1b\[[A-D]|[^]/g)) {
      if (part === '\x1b[200~' || part === '\x1b[201~') pasting = part === '\x1b[200~';
      else if (part === '\r' && !pasting) {
        if (terminal.draft) {
          agent.submissions.push(terminal.draft);
          terminal.transcript.push(`• Asked: ${terminal.draft}`);
          Object.assign(terminal, { draft: null, working: true });
        }
      } else if (part === '\x7f') terminal.draft = (terminal.draft ?? '').slice(0, -1);
      else if (part >= ' ' && part.length === 1) terminal.draft = (terminal.draft ?? '') + part;
    }
    terminal.draft ||= null;
    agent.draw();
  };
  agent.attach = ({ cols, rows }) => {
    const exits = [];
    let viewer = () => {};
    const resize = (nextCols, nextRows) => {
      if (terminal.cols === nextCols && terminal.rows === nextRows) return;
      agent.sizes.push([nextCols, nextRows]);
      Object.assign(terminal, { cols: nextCols, rows: nextRows });
      setTimeout(agent.draw, REDRAW_MS);
    };
    resize(cols, rows);
    return {
      write: agent.read,
      resize,
      onData(listener) { viewer = listener; viewers.add(viewer); },
      onExit(listener) { exits.push(listener); },
      kill() { viewers.delete(viewer); setImmediate(() => { for (const exit of exits) exit({ exitCode: 0 }); }); },
    };
  };
  agent.picture = picture;
  agent.draw();
  return agent;
}

async function bundleApp() {
  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './src/styles/global.css';
        import { PerformanceProvider } from './src/components/pipelines/PerformanceSignals';
        import App from './src/App';
        createRoot(document.getElementById('root')).render(<PerformanceProvider><App /></PerformanceProvider>);`,
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'jsx',
    },
    bundle: true, outfile: 'test.js', write: false, jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{"PROD":true,"DEV":false}' },
  });
  return new Map(bundle.outputFiles.map(file => [`/${file.path.split('/').at(-1)}`, file.text]));
}

const listed = (data, size = 100) => ({ data, page: { currentPage: 0, size, totalElements: data.length, totalPages: data.length ? 1 : 0, hasNextPage: false } });
const NOTHING_IN = [
  'tasks', 'terminal-waiting', 'agent-sessions', 'assistant/activity', 'evals/batches', 'evals/cases', 'pipelines/runs', 'pipelines/roles', 'pipelines/workflows', 'pipelines/builtin-workflows',
  'pipelines/templates', 'pipelines/step-presets', 'pipelines/teams', 'pipelines/improvements/performance', 'terminal-drivers', 'session-naming/titles',
  'pipelines/agent-reliability', 'pipelines/agent-plugins', 'evals/qualifications', 'crew-settings/models',
];

/**
 * `names` are the terminals of the project `demo`, each with one conversation: a name runs Codex, and
 * `{ name, provider }` another agent. With `configured: false` nothing is set up yet: the owner does
 * that in Settings, over the real routes. The stage serves the App on a free loopback port. `unknown`
 * lists requests it had no answer for.
 */
export async function createSuggestionStage(names, { configured = true } = {}) {
  const cast = names.map(entry => (typeof entry === 'string' ? { name: entry, provider: 'codex' } : entry));
  const bench = await createSuggestionBench();
  const agents = new Map();
  const unknown = [];
  const sessions = new Map();
  const openedAt = new Date().toISOString();
  const runtime = {
    ...bench.terminals.runtime,
    type: 'tmux',
    isAvailable: () => true,
    isSessionRecoverable: sessionId => agents.has(sessionId),
    getSessionIncarnation: sessionId => bench.terminals.get(sessionId)?.incarnationId ?? null,
    getSessionSize(sessionId) {
      const { cols, rows } = agents.get(sessionId).terminal;
      return { cols, rows };
    },
    resizeSession() {},
    captureSessionSnapshot: sessionId => ({ data: agents.get(sessionId).picture(), lineCount: 1, windowLines: 10_000, historyGuaranteed: true }),
    spawn: ({ sessionId, cols, rows }) => agents.get(sessionId).attach({ cols, rows }),
  };

  if (configured) bench.configure();
  cast.forEach(({ name, provider }, index) => {
    const conversation = bench.terminal(name, provider, index + 1);
    const agent = Object.assign(inventAgent(conversation.terminal, provider), { conversation, provider, bound: true });
    // The bench writes the command line anew with every turn; an unbound terminal shows another program's.
    let { argv } = conversation;
    Object.defineProperty(conversation, 'argv', { enumerable: true, get: () => (agent.bound ? argv : ['unknown-program']), set: value => { argv = value; } });
    agents.set(name, agent);
  });

  const assets = await bundleApp();
  const app = express();
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/test.css"><div id="root"></div><script src="/test.js"></script>'));
  for (const [path, text] of assets) app.get(path, (_req, res) => res.type(path.endsWith('css') ? 'css' : 'js').send(text));
  app.get('/favicon.svg', (_req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  app.use('/api', (_req, res, next) => { res.set('X-Trace-Id', randomUUID()); next(); });
  for (const path of NOTHING_IN) app.get(`/api/${path}`, (req, res) => res.json(listed([], Number(req.query.size ?? 100))));
  const fixed = {
    '/api/projects': () => [{ name: 'demo', path: '/srv/demo', repositories: [] }],
    '/api/sessions': () => cast.map(({ name: sessionId }) => ({
      sessionId, project: 'demo', cwd: '/srv/demo', alive: true, host: 'local', worktreePath: null, startedAt: openedAt, lastOutputAt: openedAt, finished: false, statusMuted: false,
      ...classifyTerminalExecution({ paneCurrentCommand: bench.terminals.get(sessionId).command, paneDead: '0', snapshotText: bench.terminals.get(sessionId).screen.rows.join('\n'), subagentPanes: [], quietSeconds: 0 }),
    })),
    '/api/health': () => ({ terminalCreationAllowed: true }),
    '/api/config': () => ({}),
    '/api/system/resources': () => ({ cpu: { usage_percent: 9 }, memory: { usage_percent: 20 }, disk: { usage_percent: 30 } }),
    '/api/hosts': () => [],
    '/api/session-naming/settings': () => ({ agentId: '', effort: null }),
    '/api/assistant/settings': () => ({ agentId: '', effort: null, fullPermissions: false }),
    '/api/terminal-driver-settings': () => ({ agentId: '', effort: null, promptCap: 15 }),
    '/api/crew-settings': () => ({ enabled: false, revision: null, providers: [{ id: 'claude', efforts: ['high'] }], profiles: {}, example: {} }),
    '/api/pipelines/settings': () => ({
      setupAgentId: null, setupEffort: null, defaultBaseBranch: null, agentPluginsOff: [], revision: 1,
      timeouts: { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 },
    }),
  };
  app.use(createPromptSuggestionsRouter({ store: bench.settings, logger: bench.logger }));
  app.get('/api/pipelines/agents', (req, res) => res.json(listed(bench.agents.list(), Number(req.query.size ?? 100))));
  for (const [path, answer] of Object.entries(fixed)) app.get(path, (_req, res) => res.json(answer()));
  app.get('/api/config/:key', (_req, res) => res.json({}));
  app.use((req, res) => { unknown.push(`${req.method} ${req.path}`); res.status(404).json({ error: 'Not on this stage' }); });

  const server = http.createServer(app);
  const sockets = new WebSocketServer({ server, path: '/ws/terminal' });
  sockets.on('connection', (ws, req) => handleWsConnection(ws, req, sessions, runtime, new Set(), new Set(), { suggestions: bench.service.transport }));
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });

  return {
    bench, unknown,
    url: `http://127.0.0.1:${server.address().port}/`,
    agent: name => agents.get(name),
    /** What the suggestion service logged: events with fixed words, never the conversation. */
    logged: () => Object.values(bench.logger).flatMap(method => method.mock.calls),
    /** The owner's request is answered; whatever stood in the input is gone. `damaged` takes away evidence before anything reads it. */
    turn(name, request, reply = 'Done.', { damaged = false } = {}) {
      const { conversation, draw } = agents.get(name);
      conversation.begin(request);
      draw();
      conversation.end(reply);
      if (damaged) conversation.damage();
      draw();
    },
    /** No process of this terminal has a conversation open any more, or it has again. */
    bind(name, bound) { agents.get(name).bound = bound; },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise(resolve => { sockets.close(resolve); });
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await bench.close();
    },
  };
}
