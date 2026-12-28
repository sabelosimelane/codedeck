/** The recovery commands of members, the owner's answer over the socket and the program that carries it. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeOwnerFile, writeOwnerFile } from '../src/report.js';
import { readCommand } from '../src/service/protocol.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { BIN } from '../test-support/project.js';
import { temporaryFolder } from '../test-support/repo.js';

const CREW = fileURLToPath(new URL('../bin/crew.cjs', import.meta.url));
const runId = '00000000-0000-4000-8000-000000000070';
const otherCrew = '10000000-0000-4000-8000-000000000071';
const workflowRunId = '00000000-0000-4000-8000-000000000072';
const operationId = '00000000-0000-4000-8000-000000000073';
const memberToken = 'b'.repeat(64);

const diagnose = {
  rule: 'R1', missed: 'The late write', approach: 'Check before each write', why: 'The first check ran too early',
  callers: 'save and publish', regressions: [{ case: 'changed during the last wait', test: 'refuses a stale session' }],
};
const unable = { reason: 'No safe test target', evidence: 'the suite needs a live server' };
const reconcile = { rule: 'R2', sameAs: null, reason: 'A different rule' };
const input = { workflowRunId, crewRunId: runId, questionId: 'Q1', generation: 2, operationId, answer: 'Use the other store' };

describe('recovery commands', () => {
  it.each([['diagnose', diagnose], ['unable', unable], ['reconcile', reconcile], ['reconcile', { ...reconcile, sameAs: 'R1' }]])(
    'reads %s', (command, args) => {
      expect(readCommand(command, args)).toMatchObject({ run: command, args });
    });

  it.each([['diagnose', diagnose], ['unable', unable], ['reconcile', reconcile]])('refuses a missing, malformed or unknown field of %s', (command, args) => {
    for (const field of Object.keys(args)) {
      const { [field]: _removed, ...missing } = args;
      expect(() => readCommand(command, missing), field).toThrow();
      expect(() => readCommand(command, { ...args, [field]: true }), field).toThrow();
    }
    expect(() => readCommand(command, { ...args, extra: 1 })).toThrow();
  });

  it('reads the owner’s answer and refuses hostile values', () => {
    expect(readCommand('recovery.answer', input)).toMatchObject({ run: 'recoveryAnswer', args: input });
    for (const [field, value] of [
      ['workflowRunId', '../x'], ['crewRunId', 'x'], ['questionId', `${runId}:Q1`], ['generation', 0], ['operationId', 'once'],
      ['answer', ''], ['answer', '   '], ['answer', 'x'.repeat(2001)], ['answer', 'a\u0000b'], ['answer', 'a\u001bb'], ['answer', ['yes']],
    ]) expect(() => readCommand('recovery.answer', { ...input, [field]: value }), field).toThrow();
    expect(() => readCommand('recovery.answer', { ...input, via: 'terminal' })).toThrow();
  });

  it('keeps the line breaks of an answer', () => {
    expect(readCommand('recovery.answer', { ...input, answer: 'Stop.\nThen retry.' }).args.answer).toBe('Stop.\nThen retry.');
  });
});

const open = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

/** A service of its own with a board that only records what it was asked. */
async function served({ result = { state: 'applied', reason: null }, answers = true } = {}) {
  const folder = temporaryFolder();
  open.push(() => folder.remove());
  const socketPath = socketPathFor(folder.root, runId);
  const asked = [];
  const record = name => (...given) => { asked.push([name, ...given]); return { done: name }; };
  const board = {
    memberOfToken: (_run, token) => (token === memberToken ? 'm1' : null),
    diagnose: record('diagnose'), unable: record('unable'), reconcile: record('reconcile'), recoveryAnswer: record('member answer'),
  };
  let token = null;
  const server = createCrewServer({
    board, runId, socketPath,
    owner: {
      token: () => token,
      board: () => ['Round 1'],
      ...(answers && { recoveryAnswer: async args => { asked.push(['answer', args]); return result; } }),
    },
    onError: error => asked.push(['error', error.message]),
  });
  await server.listen();
  token = writeOwnerFile({ socketPath, worktree: '/srv/app' });
  open.push(() => server.close());
  return { home: folder.root, folder, socketPath, asked, server, token: () => token };
}

const run = (file, args, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});

describe('crew command', () => {
  it.each([['diagnose', diagnose], ['unable', unable], ['reconcile', reconcile]])('%s sends the file to the board as the member', async (command, args) => {
    const crew = await served();
    const file = path.join(crew.home, 'request.json');
    writeFileSync(file, JSON.stringify(args));
    const result = await run(CREW, [command, '--file', file], { CREW_SOCKET: crew.socketPath, CREW_TOKEN: memberToken });
    expect(result.status, result.stderr).toBe(0);
    expect(crew.asked).toEqual([[command, { runId, memberId: 'm1' }, args]]);
  });

  it.each(['diagnose', 'unable', 'reconcile'])('%s needs --file', async command => {
    const result = await run(CREW, [command], { CREW_SOCKET: '/srv/none.sock', CREW_TOKEN: memberToken });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--file');
  });
});

const answerOf = async (home, given = input) => (await import('../src/recovery-answer.js')).recoveryAnswer(home, given);

describe('the owner’s answer', () => {
  it('reaches the running crew with the owner’s token, and again after a lost reply', async () => {
    const crew = await served({ result: { state: 'replayed', reason: null } });
    expect(await answerOf(crew.home)).toEqual({ state: 'replayed', reason: null });
    expect(await answerOf(crew.home)).toEqual({ state: 'replayed', reason: null });
    expect(crew.asked).toEqual([['answer', input], ['answer', input]]);
  });

  it('refuses a member, who never reaches the board', async () => {
    const crew = await served();
    const reply = await new Promise((resolve, reject) => {
      import('node:net').then(({ default: net }) => {
        const chunks = [];
        const socket = net.connect(crew.socketPath, () => socket.write(`${JSON.stringify({ token: memberToken, command: 'recovery.answer', args: input })}\n`));
        socket.on('data', chunk => chunks.push(chunk));
        socket.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
        socket.on('error', reject);
      });
    });
    expect(reply).toMatchObject({ code: 3 });
    expect(reply.error).toMatch(/owner/);
    expect(crew.asked).toEqual([]);
  });

  it.each(['status', 'finish', 'diagnose'])('keeps the owner from %s', async command => {
    const crew = await served();
    const { default: net } = await import('node:net');
    const reply = await new Promise(resolve => {
      const chunks = [];
      const socket = net.connect(crew.socketPath, () => socket.write(`${JSON.stringify({ token: crew.token(), command, args: {} })}\n`));
      socket.on('data', chunk => chunks.push(chunk));
      socket.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
    });
    expect(reply.code).toBe(3);
    expect(crew.asked).toEqual([]);
  });

  it('is offline when no crew ran, when it left, and when it was killed and left its files', async () => {
    const folder = temporaryFolder();
    open.push(() => folder.remove());
    const offline = { state: 'offline', reason: expect.any(String) };
    expect(await answerOf(folder.root)).toEqual(offline);

    const socketPath = socketPathFor(folder.root, runId);
    const script = `require('node:fs').mkdirSync(${JSON.stringify(path.dirname(socketPath))}, { recursive: true });
      require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write('up'))`;
    const child = spawn(process.execPath, ['-e', script]);
    await once(child.stdout, 'data');
    writeOwnerFile({ socketPath, worktree: '/srv/app' });
    child.kill('SIGKILL');
    await once(child, 'close');
    expect(await answerOf(folder.root)).toEqual(offline);
    removeOwnerFile(socketPath);
    expect(await answerOf(folder.root)).toEqual(offline);
  });

  it('is offline for another crew whose socket name is the same', async () => {
    const crew = await served();
    expect(await answerOf(crew.home, { ...input, crewRunId: '00000000-1111-4000-8000-000000000071' })).toMatchObject({ state: 'offline' });
    expect(await answerOf(crew.home, { ...input, crewRunId: otherCrew })).toMatchObject({ state: 'offline' });
    expect(crew.asked).toEqual([]);
  });

  it('fails when the crew cannot take answers or replies with something else', async () => {
    const deaf = await served({ answers: false });
    await expect(answerOf(deaf.home)).rejects.toThrow(/internal error/);
    for (const result of [null, { state: 'done', reason: null }, { state: 'applied' }, { state: 'applied', reason: null, more: 1 }]) {
      const crew = await served({ result });
      await expect(answerOf(crew.home)).rejects.toThrow(TypeError);
    }
  });

  it('refuses an incomplete or unknown input before asking', async () => {
    const crew = await served();
    for (const field of Object.keys(input)) {
      const { [field]: _removed, ...missing } = input;
      await expect(answerOf(crew.home, missing), field).rejects.toThrow();
    }
    await expect(answerOf(crew.home, { ...input, extra: 1 })).rejects.toThrow();
    await expect(answerOf(crew.home, null)).rejects.toThrow(/not valid/);
    expect(crew.asked).toEqual([]);
  });

  it('is printed by the program as one line', async () => {
    const crew = await served();
    // A short home: the program builds the socket path under it, and macOS keeps 104 bytes of one.
    const userHome = { root: mkdtempSync('/tmp/crew-') };
    open.push(() => rmSync(userHome.root, { recursive: true, force: true }));
    symlinkSync(crew.home, path.join(userHome.root, '.codedeck-crew'));
    const result = await run(BIN, ['recovery-answer', JSON.stringify(input)], { HOME: userHome.root });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ state: 'applied', reason: null });
    for (const bad of [['recovery-answer'], ['recovery-answer', '{'], ['recovery-answer', '{}']]) {
      expect(spawnSync(process.execPath, [BIN, ...bad], { env: { ...process.env, HOME: userHome.root } }).status).toBe(1);
    }
  });
});
