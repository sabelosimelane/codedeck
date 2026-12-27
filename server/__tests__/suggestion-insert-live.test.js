import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalRuntime, isTmuxAvailable } from '../terminal-runtime.js';
import { createDriverPanes } from '../terminal-driver/pane.js';
import { createSuggestionBench, until, uuid } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 25_000 });

const SESSION = 'suggestion-insert-fixture';
const TARGET = `=${SESSION}:`;
const INCARNATION = uuid(7);
const REQUEST = 'Keep "quotes", $(printf x), `printf y`, \\, ! and café literal.';
const REPLY = 'The test data includes shell punctuation.';
const TEXT = `Go on after: ${REQUEST}`;
const RECORDER = fileURLToPath(new URL('./helpers/byte-recorder.mjs', import.meta.url));

describe.skipIf(!isTmuxAvailable())('insertion through the real runtime on a private tmux socket', () => {
  let dir;
  let socket;
  let log;
  let runtime;
  let bench;
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { stdio: 'pipe', encoding: 'utf8' });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dir = mkdtempSync(path.join(tmpdir(), 'cd-insert-'));
    socket = path.join(dir, `tmux-${process.getuid()}`, 'default');
    log = path.join(dir, 'bytes.jsonl');
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_TMPDIR', dir);
    vi.stubEnv('TERM', 'xterm-256color');
    runtime = createTerminalRuntime('tmux');
  });

  afterEach(async () => {
    try {
      await bench?.close();
    } finally {
      try {
        if (existsSync(socket)) tmux('kill-server');
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
        bench = undefined;
        dir = undefined;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
      }
    }
  });

  function records() {
    if (!existsSync(log)) return [];
    const lines = readFileSync(log, 'utf8').split('\n');
    return lines.slice(0, -1).map(line => JSON.parse(line));
  }
  const bytes = () => Buffer.concat(records().map(record => Buffer.from(record.hex, 'hex')));
  const submissions = () => records().flatMap(record => record.submissions);

  async function open(bracketed) {
    bench = await createSuggestionBench({ liveRuntime: runtime, tmuxSocketPath: socket });
    bench.configure();
    const cli = path.join(dir, 'codex');
    copyFileSync(process.execPath, cli, constants.COPYFILE_FICLONE);
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', SESSION, '-c', bench.cwd,
      '-x', '80', '-y', '24', cli, RECORDER, log, bracketed ? 'bracketed' : 'bare');
    tmux('set-option', '-t', TARGET, '@codedeck_incarnation', INCARNATION);
    const panes = createDriverPanes({ runtime, hostOf: () => 'local' });
    await vi.waitFor(async () => {
      expect((await panes.observe(SESSION))?.input.kind).toBe('empty');
    }, { timeout: 8000 });
    const ready = await until(() => records()[0], 'the recorder starting in the requested paste mode');
    expect(ready.mode).toBe(bracketed ? 'bracketed' : 'bare');
    const identity = (await runtime.identifyDriverPanes([SESSION])).get(SESSION);
    expect(identity).toMatchObject({ incarnationId: INCARNATION });
    bench.terminal(SESSION, 'codex', 7, [[REQUEST, REPLY]], { identity });
    const tab = await bench.look(SESSION, { bracketed: ready.mode === 'bracketed' });
    const advice = await tab.shows('visible');
    expect(advice.text).toBe(TEXT);
    expect(bytes()).toEqual(Buffer.alloc(0));
    tab.insert(advice.id);
    const grant = await until(
      () => tab.frames.find(frame => frame.type === 'suggestion_insert' || frame.type === 'protocol_error'),
      'the insertion authorization',
    );
    expect(grant).toEqual({ type: 'suggestion_insert', id: advice.id, inputGeneration: 0 });
    return { tab, grant };
  }

  it.each([true, false])('records an editable literal paste with bracketed mode %s', async bracketed => {
    const { tab, grant } = await open(bracketed);
    const expected = Buffer.from(bracketed ? `\x1b[200~${TEXT}\x1b[201~` : TEXT);
    expect(bytes()).toEqual(Buffer.alloc(0));
    expect(tab.paste(grant)).toBe(true);
    await until(() => bytes().length >= expected.length, 'the literal bytes in the pane');
    expect(bytes()).toEqual(expected);
    expect(bytes().includes(13) || bytes().includes(10)).toBe(false);
    expect(records().at(-1).draft).toBe(TEXT);
    expect(submissions()).toEqual([]);

    tab.type('\x7f?');
    const edited = `${TEXT.slice(0, -1)}?`;
    await until(() => records().at(-1)?.draft === edited, 'the edited line in the pane');
    expect(submissions()).toEqual([]);

    tab.type('\r');
    await until(() => submissions().length, 'the deliberate Enter reaching the pane');
    await bench.pass();
    expect(bytes()).toEqual(Buffer.concat([expected, Buffer.from('\x7f?\r')]));
    expect(submissions()).toEqual([edited]);
  });

  it('drops authorization after disconnect and never replays bytes on reconnect', async () => {
    const { tab, grant } = await open(true);
    await tab.close();
    expect(tab.paste(grant)).toBe(false);
    const reconnected = await bench.look(SESSION, { bracketed: true });
    await bench.pass();
    expect(reconnected.frames.filter(frame => frame.type === 'suggestion_insert')).toEqual([]);
    expect(reconnected.names()).not.toContain('visible');
    expect(bytes()).toEqual(Buffer.alloc(0));
    expect(submissions()).toEqual([]);
    reconnected.type('manual');
    await until(() => bytes().length >= 6, 'ordinary input from the new attachment');
    expect(bytes()).toEqual(Buffer.from('manual'));
    expect(submissions()).toEqual([]);
  });
});
