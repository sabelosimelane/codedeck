import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { adapterOf } from '../src/adapters/index.js';
import { runTurn } from '../src/turns.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder, env, log;
beforeEach(() => {
  folder = temporaryFolder();
  log = path.join(folder.root, 'members', 'm1', 'turn-1.log');
  env = { ...process.env, PATH: `${path.join(folder.root, 'bin')}:${process.env.PATH}`, OUT: folder.root };
});
afterEach(() => folder.remove());

it('frames the entire multiline Antigravity prompt as a single user event on stdin', async () => {
  writeFiles(folder.root, { 'bin/agy': '#!' + process.execPath + '\n' + "require('fs').writeFileSync('input',require('fs').readFileSync(0))" });
  chmodSync(path.join(folder.root, 'bin/agy'), 0o755);
  const prompt = 'one\ntwo';
  const result = await take({ adapter: adapterOf('agy'), prompt });
  expect(result.outcome).toBe('failed');
  expect(readFileSync(path.join(folder.root, 'input'), 'utf8')).toEqual(JSON.stringify({
    event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] },
  }) + '\n');
});

it('never submits work to a Grok replacement installed as cursor-agent', async () => {
  writeFiles(folder.root, { 'bin/cursor-agent': '#!' + process.execPath + '\n' +
    "if (process.argv[2] === '--help') console.log('Grok Build TUI'); else require('fs').writeFileSync('unexpected','ran')" });
  chmodSync(path.join(folder.root, 'bin/cursor-agent'), 0o755);
  await expect(take({ adapter: adapterOf('cursor'), model: 'auto' })).rejects.toThrow(/Grok Build/);
  expect(existsSync(path.join(folder.root, 'unexpected'))).toBe(false);
});

it('honours a stop received while checking the provider before starting a turn', async () => {
  const controller = new AbortController();
  const adapter = { ...adapterOf('claude'), preflight: async () => controller.abort(), args: () => {
    throw new Error('unexpected launch after stop');
  } };
  await expect(take({ adapter, signal: controller.signal })).resolves.toMatchObject({ outcome: 'stopped', exitCode: null });
  expect(existsSync(log)).toBe(false);
});

const agent = script => {
  writeFiles(folder.root, { 'bin/claude': `#!/bin/sh\n${script}\n` });
  chmodSync(path.join(folder.root, 'bin/claude'), 0o755);
};
const result = `echo '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$id"'","usage":{"input_tokens":1,"output_tokens":2}}'`;
const take = (more = {}) => runTurn({
  adapter: adapterOf('claude'), model: 'opus', effort: null, conversationId: null, prompt: 'Build the form', cwd: folder.root, env,
  logFile: log, timeoutMs: 30_000, ...more,
});
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: there is no such process.
    return false;
  }
};
const soon = () => new Promise(resolve => setTimeout(resolve, 300));

describe('a turn', () => {
  it('gives the prompt on standard input, in a process group of its own, and keeps a private log', async () => {
    agent(`echo "$@" > "$OUT/argv"; cat > "$OUT/stdin"; ps -o pgid= -p $$ > "$OUT/pgid"; echo $$ > "$OUT/pid"; echo "warned" >&2; id=$(echo "$@" | sed 's/.*--session-id //'); ${result}`);
    const done = await take();
    expect(readFileSync(path.join(folder.root, 'stdin'), 'utf8')).toBe('Build the form');
    expect(readFileSync(path.join(folder.root, 'argv'), 'utf8')).not.toContain('Build the form');
    expect(readFileSync(path.join(folder.root, 'pgid'), 'utf8').trim()).toBe(readFileSync(path.join(folder.root, 'pid'), 'utf8').trim());
    expect(done).toMatchObject({ outcome: 'ok', exitCode: 0, tokens: { input: 1, output: 2 }, costUsd: null });
    expect(done.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(log)).mode & 0o777).toBe(0o700);
    expect(readFileSync(log, 'utf8')).toMatch(/warned[\s\S]*"type":"result"|"type":"result"[\s\S]*warned/);
  });

  it('does not tell Claude Code that it runs inside another session', async () => {
    agent(`echo "inside=\${CLAUDECODE:-no}" > "$OUT/inside"; id=x; ${result}`);
    env.CLAUDECODE = '1';
    await take();
    expect(readFileSync(path.join(folder.root, 'inside'), 'utf8')).toBe('inside=no\n');
  });

  it('resumes a conversation it was given', async () => {
    agent(`echo "$@" > "$OUT/argv"; id=kept; ${result}`);
    const done = await take({ conversationId: 'kept' });
    expect(readFileSync(path.join(folder.root, 'argv'), 'utf8')).toContain('--resume kept');
    expect(done.conversationId).toBe('kept');
  });

  it('that runs too long is ended with everything it started, and keeps the conversation it resumed', async () => {
    agent('sleep 60 & echo $! > "$OUT/child"; wait');
    const started = Date.now();
    const done = await take({ conversationId: 'kept', timeoutMs: 500, graceMs: 200 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(done.outcome).toBe('timed_out');
    expect(done.conversationId).toBe('kept');
    await soon();
    expect(alive(Number(readFileSync(path.join(folder.root, 'child'), 'utf8')))).toBe(false);
  });

  it.each(['timed_out', 'stopped'])('that began a conversation and was %s keeps it, so that the next turn resumes it', async how => {
    agent(`id=$(echo "$@" | sed 's/.*--session-id //'); echo "$id" > "$OUT/id"; echo '{"type":"assistant","session_id":"'"$id"'"}'; echo > "$OUT/answered"; exec sleep 30`);
    const stop = new AbortController();
    const turn = take({ graceMs: 200, signal: stop.signal, timeoutMs: how === 'timed_out' ? 1500 : 30_000 });
    if (how === 'stopped') {
      await expect.poll(() => existsSync(path.join(folder.root, 'answered')), { timeout: 10_000 }).toBe(true);
      await soon();
      stop.abort();
    }
    expect(await turn).toMatchObject({ outcome: how, conversationId: readFileSync(path.join(folder.root, 'id'), 'utf8').trim() });
  });

  it.each([
    ['claude', 'stopped'], ['claude', 'timed_out'], ['codex', 'stopped'], ['opencode', 'stopped'],
  ])('of %s that was %s before the CLI reported a conversation keeps none', async (provider, how) => {
    writeFiles(folder.root, { [`bin/${provider}`]: '#!/bin/sh\nexec sleep 30\n' });
    chmodSync(path.join(folder.root, 'bin', provider), 0o755);
    const stop = new AbortController();
    if (how === 'stopped') setTimeout(() => stop.abort(), 300);
    const done = await take({ adapter: adapterOf(provider), graceMs: 200, signal: stop.signal, timeoutMs: how === 'timed_out' ? 300 : 30_000 });
    expect(done).toMatchObject({ outcome: how, conversationId: null });
  });

  it.each([['that exits without output', 'exit 1'], ['whose resumed conversation is not there', 'echo "No conversation found" >&2; exit 1']])(
    'that failed, %s, keeps no conversation', async (name, script) => {
      agent(script);
      expect(await take({ conversationId: name.startsWith('whose') ? 'gone' : null })).toMatchObject({ outcome: 'failed', conversationId: null });
    },
  );

  it('leaves nothing running when it ends by itself', async () => {
    agent(`sleep 60 > /dev/null 2>&1 & echo $! > "$OUT/child"; id=x; ${result}`);
    await take();
    await soon();
    expect(alive(Number(readFileSync(path.join(folder.root, 'child'), 'utf8')))).toBe(false);
  });

  it('can be stopped', async () => {
    agent('sleep 60');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    expect((await take({ signal: stop.signal, graceMs: 200 })).outcome).toBe('stopped');
  });

  it('does not start once stopped', async () => {
    agent('echo yes > "$OUT/ran"');
    expect((await take({ signal: AbortSignal.abort() })).outcome).toBe('stopped');
    expect(existsSync(path.join(folder.root, 'ran'))).toBe(false);
  });

  it('fails when the command ends badly, also with a good result', async () => {
    agent(`id=x; ${result}; exit 3`);
    expect(await take()).toMatchObject({ outcome: 'failed', exitCode: 3 });
  });

  it('says when the command cannot be started', async () => {
    env.PATH = path.join(folder.root, 'none');
    await expect(take()).rejects.toThrow(/claude.*ENOENT/);
  });
});
