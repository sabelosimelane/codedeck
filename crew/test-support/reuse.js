/** A second service socket over the staffing fixture, with a check executor controlled by the test. */
import { vi } from 'vitest';
import * as identity from '../src/check-identity.js';
import { runFocused } from '../src/focused-test.js';
import { createChecks } from '../src/checks.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { renameSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createBoard } from '../src/board/board.js';
import { checkedRecord } from '../src/board/reuse-records.js';
import { readRows } from '../src/board/rows.js';
import { processLogOf } from '../src/clean.js';
import { openCrew } from '../src/crew.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { crew } from './client.js';
import { writeFiles } from './repo.js';
import { staffingRun } from './staffing.js';

const workflowRunId = '00000000-0000-4000-8000-000000000058';
const link = { workflowRunId, stepIndex: 1, attempt: 1 };

async function until(read, description) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause(10);
  }
}

/** A detachable process group that acknowledges a message only while it is alive. */
async function childWorker() {
  const child = spawn(process.execPath, ['-e', `
    process.on('message', value => {
      if (value === 'end') process.disconnect();
      else if (value === 'ping') process.send('pong');
    });
    process.send('ready');
  `], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = once(child, 'exit');
  await once(child, 'message');
  return {
    pid: child.pid,
    async ping() {
      const reply = once(child, 'message');
      child.send('ping');
      const [value] = await reply;
      return value;
    },
    async close() {
      if (child.connected) child.send('end');
      await closed;
    },
  };
}

export async function reuseRun(options) {
  const fixture = await staffingRun(options);
  const runId = fixture.runId();
  const primary = socketPathFor(fixture.home, runId);
  const socketPath = path.join(path.dirname(primary), 'reuse.sock');
  const tokens = new Map();
  const children = [];
  const calls = [];
  let cursor = 0;
  let sequence = 0;
  let server;
  let stop;
  const board = createBoard({
    db: fixture.db, home: fixture.home, adaptive: { intent: 'deliver' }, currentLink: () => link,
    onStops(requests) { stop?.(requests); },
  });
  const comparisons = vi.spyOn(identity, 'compareIdentity');

  const checks = createChecks({
    db: fixture.db, runId, now: () => new Date(), currentLink: () => link, board, home: fixture.home,
    environment: async () => ({ PATH: process.env.PATH }),
    processes: processLogOf(fixture.home, runId), signal: () => undefined,
    execute: async given => {
      const gate = Promise.withResolvers();
      calls.push({ finish: gate.resolve });
      await gate.promise;
      return runFocused(given);
    },
  });

  const token = member => {
    if (!tokens.has(member)) tokens.set(member, board.renewToken(runId, member));
    return tokens.get(member);
  };
  const command = (member, args) => crew({ CREW_SOCKET: socketPath, CREW_TOKEN: token(member) }, args);
  const json = (member, name, value) => {
    const file = `requests/${++sequence}.json`;
    writeFiles(fixture.folder.root, { [file]: JSON.stringify(value) });
    return command(member, [name, '--file', path.join(fixture.folder.root, file)]);
  };
  const events = kind => readRows(fixture.db, 'events', { run_id: runId, kind })
    .map(event => ({ ...event, body: checkedRecord(event) }));

  server = createCrewServer({
    board: { ...board, test: checks.test, update: fixture.merge.update, finish: fixture.merge.finish },
    runId, socketPath, onError: error => fixture.internal.push(error),
  });
  await server.listen();

  async function execution(answer) {
    const selected = cursor++;
    const process = until(() => calls[selected], `focused invocation ${selected + 1}`);
    return Promise.race([process, answer.then(reply => {
      throw new Error(`Expected a focused execution, CLI ended: ${reply.stderr || JSON.stringify(reply.result)}`);
    })]);
  }

  return {
    ...fixture, board, command, json, events, execution,
    invocations: () => calls.length,
    async runCheck(member, request) {
      const answer = json(member, 'test', request);
      const ready = await execution(answer);
      ready.finish();
      const reply = await answer;
      if (reply.code !== 0) throw new Error(reply.stderr);
      return reply.result;
    },
    comparisonCount: () => comparisons.mock.calls.length,
    async waitForConsumer(previous) {
      // Attachment is journaled only after the result. Wait for the real identity comparison
      // while the running producer remains blocked, then let that comparison's continuation run.
      await until(() => comparisons.mock.calls.length > previous, 'the consumer identity comparison');
      await new Promise(resolve => setImmediate(resolve));
    },
    async worker(member) {
      const child = await childWorker();
      children.push(child);
      const processes = processLogOf(fixture.home, runId);
      processes.track(child.pid);
      const turn = board.startTurn(runId, member, link);
      return {
        turn,
        async end(tokens) {
          await child.close();
          processes.untrack(child.pid);
          board.endTurn(runId, member, turn, {
            outcome: 'stopped', exitCode: 0, conversationId: null, totals: { tokens: false, cost: false }, tokens, costUsd: null,
          });
        },
      };
    },
    async replacement() {
      const child = await childWorker();
      children.push(child);
      writeFiles(fixture.home, { [`runs/${runId}/processes/${child.pid}.json`]:
        JSON.stringify({ pid: child.pid, started: 'Sat, 01 Jan 2000 00:00:00' }) });
      return child;
    },
    turns: member => readRows(fixture.db, 'turns', { run_id: runId, member_id: member }),
    /** The client disconnects after the transaction publishes its durable stop, before acknowledging it. */
    disconnectAfterStop(member, evidence) {
      return new Promise((resolve, reject) => {
        const socket = net.connect(socketPath, () => {
          socket.write(`${JSON.stringify({ token: token(member), command: 'evidence', args: evidence })}\n`);
        });
        const timeout = setTimeout(() => socket.destroy(new Error('No stop was dispatched')), 3000);
        stop = () => { clearTimeout(timeout); stop = null; socket.destroy(); resolve(); };
        socket.on('data', data => socket.destroy(new Error(`Received a reply before the stop: ${data}`)));
        socket.on('error', error => { clearTimeout(timeout); stop = null; reject(error); });
      });
    },
    async restartWithRecovery() {
      await server.close();
      server = null;
      // Simulate the original listener disappearing while retaining its board database.
      renameSync(primary, `${primary}.before`);
      try {
        const halt = new AbortController();
        const driver = await openCrew({
          worktree: fixture.worktree, home: fixture.home, profileName: 'builder', print: () => {}, random: () => 0,
          env: { PATH: fixture.folder.root },
          autoChecks: true, adaptive: { intent: 'deliver' }, onCounts: () => halt.abort(),
          services: { any: () => false, has: () => false, up: async () => {}, env: async () => ({}) },
        });
        try {
          await driver.advance(halt.signal).catch(error => {
            if (!halt.signal.aborted || !/interrupted/.test(error.message)) throw error;
          });
        } finally {
          await driver.close();
        }
      } finally {
        renameSync(`${primary}.before`, primary);
      }
    },
    async close() {
      for (const item of calls) item.finish();
      try {
        await server?.close();
        await Promise.all(children.map(child => child.close()));
      } finally {
        comparisons.mockRestore();
        await fixture.close();
      }
    },
  };
}
