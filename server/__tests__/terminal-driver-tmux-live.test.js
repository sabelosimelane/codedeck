import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTerminalRuntime, isTmuxAvailable } from '../terminal-runtime.js';
import { draftShows } from '../terminal-driver/input-readers.js';
import { createDriverPanes } from '../terminal-driver/pane.js';
import { TerminalUnavailableError } from '../terminal-driver/targets.js';

const INCARNATION = '22222222-2222-4222-8222-222222222222';
const tmux = (...args) => execFileSync('tmux', args, { stdio: 'pipe', encoding: 'utf8' });

// A private tmux server with an invented program named codex. No agent, no provider, no terminal of the owner.
describe.skipIf(!isTmuxAvailable())('driver operations on a real, private tmux server', () => {
  let dir;
  let panes;
  const saved = {};
  const until = async check => { await vi.waitFor(async () => { expect(await check()).toBe(true); }, { timeout: 8000, interval: 100 }); };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cd-driver-'));
    for (const name of ['TMUX', 'TMUX_TMPDIR']) saved[name] = process.env[name];
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = dir;
    // tmux names a program by its file, links resolved, so the stand-in needs a copy of node; a clone where the disk can.
    copyFileSync(process.execPath, path.join(dir, 'codex'), constants.COPYFILE_FICLONE);
    const agent = fileURLToPath(new URL('./helpers/stand-in-agent.mjs', import.meta.url));
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'demo_app-1', '-x', '70', '-y', '20', `${path.join(dir, 'codex')} '${agent}'`);
    tmux('set-option', '-t', '=demo_app-1:', '@codedeck_incarnation', INCARNATION);
    // A second, active pane and a session whose name starts the same way: neither may be read or typed into.
    tmux('split-window', '-t', '=demo_app-1:0', 'cat');
    tmux('new-session', '-d', '-s', 'demo_app-12', 'cat');
    panes = createDriverPanes({ runtime: createTerminalRuntime('tmux'), hostOf: () => 'local' });
    await until(async () => (await panes.observe('demo.app-1'))?.input.kind === 'empty');
  }, 20_000);

  afterAll(() => {
    try { tmux('kill-server'); } finally {
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the main pane although another one is active', async () => {
    const seen = await panes.observe('demo.app-1');
    expect(seen).toMatchObject({ incarnationId: INCARNATION, foregroundCommand: 'codex', agentCli: 'codex', executionReason: 'agent_prompt_idle', historyOmitted: true });
    expect(seen.text).not.toContain('shell history');
    expect(tmux('list-panes', '-t', '=demo_app-1:0', '-f', '#{pane_active}', '-F', '#{pane_id}').trim()).not.toBe(seen.paneId);
    expect(await panes.identify(['demo.app-1', 'demo_app-12', 'gone-1'])).toEqual(new Map([['demo.app-1', { incarnationId: INCARNATION, paneId: seen.paneId }], ['demo_app-12', null], ['gone-1', null]]));
  });

  it('says with each status which terminal it is of, and null for one without an identity', async () => {
    const runtime = createTerminalRuntime('tmux');
    expect(await runtime.getSessionExecutionStateAsync('demo.app-1')).toMatchObject({ executionReason: 'agent_prompt_idle', incarnationId: INCARNATION });
    expect(await runtime.getSessionExecutionStateAsync('demo_app-12')).toMatchObject({ foregroundCommand: 'cat', incarnationId: null });
  });

  it('types exactly the line, leaves Enter to a second call, and types nowhere else', async () => {
    const line = 'Why does "$(touch x)" `run` #{pane_id} \\ -X; and what does the failing test print when it runs alone;';
    const { paneId } = await panes.observe('demo.app-1');
    await panes.typeLiteral(paneId, line);
    await until(async () => { const { input } = await panes.observe('demo.app-1'); return input.kind === 'draft' && draftShows(input.text, line); });
    expect((await panes.observe('demo.app-1')).executionReason).toBe('agent_prompt_idle');
    // tmux drops the spaces at the end of a row, but its cursor shows that one was typed.
    expect((await panes.observe('demo.app-1')).input.cursorAtEnd).toBe(true);
    tmux('send-keys', '-t', paneId, '-l', ' ');
    await until(async () => (await panes.observe('demo.app-1')).input.cursorAtEnd === false);
    expect(draftShows((await panes.observe('demo.app-1')).input.text, line)).toBe(true);
    await panes.pressEnter(paneId);
    await until(async () => (await panes.observe('demo.app-1')).executionReason === 'agent_working');
    for (const other of ['=demo_app-1:0.1', '=demo_app-12:0.0']) expect(tmux('capture-pane', '-p', '-t', other).trim()).toBe('');
  });

  it('sees a mode and disabled input', async () => {
    const { paneId } = await panes.observe('demo.app-1');
    tmux('copy-mode', '-t', paneId);
    expect(await panes.observe('demo.app-1')).toMatchObject({ inMode: true });
    tmux('send-keys', '-t', paneId, '-X', 'cancel');
    tmux('select-pane', '-d', '-t', paneId);
    expect(await panes.observe('demo.app-1')).toMatchObject({ inMode: false, inputDisabled: true });
    tmux('select-pane', '-e', '-t', paneId);
  });

  it('tells a terminal that is gone from a write that failed', async () => {
    expect(await panes.observe('demo.app-9')).toBeNull();
    await expect(panes.pressEnter('%999')).rejects.toBeInstanceOf(TerminalUnavailableError);
    tmux('kill-session', '-t', '=demo_app-1');
    expect(await panes.observe('demo.app-1')).toBeNull();
  });
});
