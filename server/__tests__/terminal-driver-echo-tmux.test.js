import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTerminalRuntime, isTmuxAvailable } from '../terminal-runtime.js';
import { driverBench, prompt } from './helpers/driver-bench.js';
import { INCARNATION } from './helpers/driver-screens.js';

const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const wrapped = 'a'.repeat(171) + ' ' + 'b'.repeat(8) + ' ' + 'c'.repeat(81);

// The suite isolates tmux in a temporary directory. Only the CLI and the
// model decision are stand-ins. The engine reads and types through real tmux.
describe.skipIf(!isTmuxAvailable())('driver delivery while a terminal draws spaces', () => {
  it.each([
    ['agy', 'agy', 'exact'], ['agy', 'agy', 'extra'],
    ['kiro', 'kiro-cli', 'exact'], ['kiro', 'kiro-cli', 'divergent'],
    ['cursor', 'cursor-agent', 'exact'], ['aider', 'aider', 'exact'], ['muse', 'muse', 'exact'],
  ])('%s (%s) handles the %s draft', async (agentCli, command, mode) => {
    const line = agentCli === 'agy' ? wrapped : 'Inspect samples then finish';
    const status = mode === 'exact' ? 'sent' : 'unconfirmed';
    const session = 'echo-' + agentCli + '-' + mode;
    const dir = mkdtempSync(path.join(process.env.TMUX_TMPDIR, 'echo-'));
    const gate = path.join(dir, 'continue');
    const program = path.join(dir, command);
    copyFileSync(process.execPath, program, constants.COPYFILE_FICLONE);
    const helper = fileURLToPath(new URL('./helpers/echo-agent.mjs', import.meta.url));
    const runtime = createTerminalRuntime('tmux');
    const literal = vi.spyOn(runtime, 'typeDriverLiteral');
    const enter = vi.spyOn(runtime, 'pressDriverEnter');
    let pane;
    const bench = driverBench({
      terminals: { runtime, get: () => pane },
      clock: { now: () => performance.now(), setTimeout, clearTimeout },
      decide: () => prompt(line),
    });
    expect(process.env.TMUX).toBeUndefined();
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', session, '-x', '186', '-y', '45', program, helper, gate, mode, agentCli);
    const socket = tmux('display-message', '-p', '-t', '=' + session + ':', '#{socket_path}').trim();
    expect(realpathSync(socket)).toBe(realpathSync(path.join(process.env.TMUX_TMPDIR, 'tmux-' + process.getuid(), 'default')));
    try {
      tmux('set-option', '-t', '=' + session + ':', '@codedeck_incarnation', INCARNATION);
      const observe = bench.panes.observe;
      await vi.waitFor(async () => {
        pane = await observe(session);
        expect(pane).toMatchObject({ foregroundCommand: command, input: { kind: 'empty' } });
      }, { timeout: 5000 });
      let firstDraft;
      vi.spyOn(bench.panes, 'observe').mockImplementation(async id => {
        const seen = await observe(id);
        if (!firstDraft && seen?.input.kind === 'draft') {
          firstDraft = seen;
          writeFileSync(gate, 'continue');
        }
        return seen;
      });
      bench.engine.start();
      const { id } = bench.drive(session, { agentCli, promptCap: 1 });
      await vi.waitFor(() => {
        expect(bench.store.history(id).turns[0]?.status).toMatch(/^(sent|unconfirmed|not_accepted)$/);
      }, { timeout: 15000 });
      const firstWord = mode === 'divergent' ? 'Respect' : line.split(' ')[0];
      expect(firstDraft).toMatchObject({ input: { text: firstWord, cursorAtEnd: false, cursorDelta: 1 } });
      expect(literal.mock.calls.map(([target, text]) => [target, text])).toEqual([[pane.paneId, line]]);
      expect(bench.logged('driver.input_doubted').map(event => event.by)).toEqual(mode === 'exact' ? [] : ['input']);
      expect(bench.store.history(id).turns[0].status).toBe(status);
      expect(enter).toHaveBeenCalledTimes(mode === 'exact' ? 1 : 0);
      const screen = tmux('capture-pane', '-p', '-t', pane.paneId);
      if (mode === 'exact') expect(screen).toContain('Received 1 submission(s), ' + line.length + ' characters');
      else expect(screen).not.toContain('submission(s)');
    } finally {
      await bench.engine.close();
      bench.db.close();
      tmux('kill-session', '-t', '=' + session);
    }
  }, 25000);
});
