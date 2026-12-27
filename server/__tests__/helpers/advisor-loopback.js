// A stand-in for the network provider behind an advisor, on 127.0.0.1 only, and the source of an
// invented advisor program that asks it. The program reports its own process and the two it starts,
// because a sandboxed one may write no file outside its work folder.
import { loopbackTestServer } from './loopback-test-server.js';

const ANSWERS = ['reply', 'fail', 'hang', 'slow', 'drop'];
const ACTS = ['ask', 'flood-stdout', 'flood-both', 'large', 'garbage'];
const ENVELOPES = {
  json: 'text => text',
  claude: 'text => JSON.stringify({ type: "result", is_error: false, result: text })',
  codex: `text => [
    { type: 'thread.started' }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' },
  ].map(event => JSON.stringify(event)).join('\\n')`,
};

function requireOneOf(field, value, allowed) {
  if (!allowed.includes(value)) throw new TypeError(`advisor loopback: ${field} must be one of ${allowed.join(', ')}`);
}

/**
 * `answer(mode)` sets what the provider does next, `requests()` counts what was asked of it, and
 * `starts` holds one `{ name, pids, cwd }` for each advisor process that ran.
 */
export async function createAdvisorLoopback({ reply, failure }) {
  for (const [field, value] of Object.entries({ reply, failure })) {
    if (typeof value !== 'string' || !value) throw new TypeError(`advisor loopback: ${field} must be nonblank text`);
  }
  const starts = [];
  const waiting = [];
  let mode = 'reply';
  let requests = 0;

  async function started(req, res) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const report = JSON.parse(body);
    if (typeof report.name !== 'string' || typeof report.cwd !== 'string' || report.pids?.length !== 3
      || !report.pids.every(pid => Number.isSafeInteger(pid) && pid > 1)) {
      throw new TypeError('advisor loopback: a start report needs a name, a cwd and three process ids');
    }
    starts.push(report);
    res.end();
    waiting.splice(0).forEach(check => check());
  }

  function advise(res) {
    requests += 1;
    if (mode === 'reply') res.end(reply);
    if (mode === 'fail') res.writeHead(500).end(failure);
    if (mode === 'drop') res.destroy();
    if (mode === 'slow') {
      const timer = setInterval(() => res.write(' '), 50);
      res.on('close', () => clearInterval(timer));
    }
    // 'hang' leaves the request open.
  }

  const server = await loopbackTestServer((req, res) => {
    if (req.url === '/advice') return advise(res);
    if (req.url === '/started') return started(req, res).catch(error => res.writeHead(400).end(error.message));
    return res.writeHead(404).end();
  });

  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    starts,
    requests: () => requests,
    answer(next) {
      requireOneOf('answer', next, ANSWERS);
      mode = next;
    },
    /** Resolves when `count` advisor processes have reported in all. The test's own limit ends the wait. */
    async untilStarted(count) {
      while (starts.length < count) await new Promise(resolve => waiting.push(resolve));
    },
  };
}

/**
 * The body of an advisor program (CommonJS). It leaves a child, and a detached one that holds its
 * stdout open, then reports. `leak` makes it write all it was given to stderr.
 */
export function advisorSource({ origin, name, envelope, act = 'ask', leak = true }) {
  requireOneOf('envelope', envelope, Object.keys(ENVELOPES));
  requireOneOf('act', act, ACTS);
  return `
const { spawn } = require('node:child_process');
const { readFileSync, writeSync } = require('node:fs');
const http = require('node:http');

const wrap = ${ENVELOPES[envelope]};
const forever = ['-e', 'setInterval(() => {}, 1000)'];
const input = readFileSync(0, 'utf8');
const act = ${JSON.stringify(act)};

function call(path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(${JSON.stringify(origin)} + path, { method: body ? 'POST' : 'GET' }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => (res.statusCode === 200 ? resolve(text) : reject(new Error('provider said ' + text))));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function print(fd, text) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
    }
  }
}

async function main() {
  const child = spawn(process.execPath, forever, { stdio: 'ignore' });
  const detached = spawn(process.execPath, forever, { stdio: ['ignore', 'inherit', 'ignore'], detached: true });
  child.unref();
  detached.unref();
  await call('/started', JSON.stringify({
    name: ${JSON.stringify(name)}, pids: [process.pid, child.pid, detached.pid], cwd: process.cwd(),
  }));
  if (${leak}) print(2, JSON.stringify([input, process.argv, process.env]));
  if (act.startsWith('flood')) {
    if (act === 'flood-both') print(2, ' '.repeat(40000));
    print(1, ' '.repeat(act === 'flood-both' ? 40000 : 65537));
    // Only being stopped ends it, so an ordinary exit cannot pass for the limit.
    setInterval(() => {}, 1000);
    return;
  }
  const answer = await call('/advice');
  if (act === 'garbage') print(1, 'Here you are: ' + input);
  else print(1, wrap(answer) + (act === 'large' ? ' '.repeat(40000) : ''));
}

main().catch(error => {
  print(2, String(error && error.stack));
  process.exit(7);
});
`;
}
