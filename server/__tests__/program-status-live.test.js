import { describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createPaneStatusWatcher } from '../program-status/watcher.js';
import { createTerminalRuntime } from '../terminal-runtime.js';

const execFileAsync = promisify(execFile);

async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// A real tmux server on its own socket folder, and the real `nc -U` that tmux pipes through.
describe('program status from a real tmux pane', () => {
  it('lets the status read take an agent\'s own report, and drop it once a shell is back in front', async () => {
    const dir = mkdtempSync(path.join('/tmp', 'cd-psr-'));
    const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = dir;
    // tmux names a pane's foreground command by its executable file, so Node copied as `opencode` passes for
    // OpenCode. (A symlink is named by its target, and a copied system binary is killed by its code signature.)
    copyFileSync(process.execPath, path.join(dir, 'opencode'), constants.COPYFILE_FICLONE);
    const runTmux = args => execFileAsync('tmux', args, { encoding: 'utf8' });
    const watcher = createPaneStatusWatcher({ socketPath: path.join(dir, 'status.sock'), runTmux, log: console });
    const runtime = createTerminalRuntime('tmux', { programStatus: watcher });
    const send = (...keys) => execFileSync('tmux', ['send-keys', '-t', '=ps-rt:0.0', ...keys]);
    try {
      await watcher.start();
      execFileSync('tmux', ['new-session', '-d', '-s', 'ps-rt', '-c', dir, '-x', '80', '-y', '24'], { stdio: 'pipe' });
      const paneId = execFileSync('tmux', ['display-message', '-p', '-t', '=ps-rt:0.0', '#{pane_id}'], { encoding: 'utf8' }).trim();
      // The first read pipes the pane. A report from the shell proves nc is connected; with no agent in
      // front it is ignored, and idle is not a status that ends with the program.
      expect((await runtime.getSessionExecutionStateAsync('ps-rt')).statusSource).toBe('screen');
      await until(async () => {
        send("printf '\\033]7501;state=idle\\033\\\\'", 'Enter');
        await new Promise(resolve => setTimeout(resolve, 200));
        return watcher.status(paneId)?.state === 'idle';
      }, 'the pipe to connect');
      // The agent reports blocked once it runs, as OpenCode reports its state after it starts.
      writeFileSync(path.join(dir, 'agent.js'), "process.stdout.write('\\x1b]7501;state=blocked:kind=permission:app=opencode\\x1b\\\\'); setInterval(() => {}, 1000);");
      send('./opencode agent.js', 'Enter');
      await until(async () => (await runtime.getSessionExecutionStateAsync('ps-rt')).statusSource === 'program', 'the agent\'s own report');
      expect(await runtime.getSessionExecutionStateAsync('ps-rt')).toMatchObject({
        foregroundCommand: 'opencode', agentCli: 'opencode', executionReason: 'agent_needs_input', needsInput: true, statusSource: 'program',
      });

      send('C-c');
      await until(async () => (await runtime.getSessionExecutionStateAsync('ps-rt')).agentCli === null, 'the shell back in front');
      expect(watcher.status(paneId)).toBeNull();
    } finally {
      await watcher.close();
      try { execFileSync('tmux', ['kill-server'], { stdio: 'pipe' }); } catch (error) {
        if (!/no server running|error connecting/.test(String(error.stderr))) throw error;
      }
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('reads what a program in the pane reports, and ends its working status when the pane closes', async () => {
    const dir = mkdtempSync(path.join('/tmp', 'cd-psl-'));
    const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = dir;
    const runTmux = args => execFileAsync('tmux', args, { encoding: 'utf8' });
    const watcher = createPaneStatusWatcher({ socketPath: path.join(dir, 'status.sock'), runTmux, log: console });
    try {
      await watcher.start();
      execFileSync('tmux', ['new-session', '-d', '-s', 'ps-live', '-x', '80', '-y', '24'], { stdio: 'pipe' });
      const paneId = execFileSync('tmux', ['display-message', '-p', '-t', '=ps-live:0.0', '#{pane_id}'], { encoding: 'utf8' }).trim();
      await watcher.ensure(paneId);
      // `ensure` returns once tmux took the pipe; nc connects a moment later. Output from before then is lost,
      // so report until the watcher has it, as an agent reporting on each change of state would.
      await until(async () => {
        execFileSync('tmux', ['send-keys', '-t', paneId, "printf '\\033]7501;state=working:app=demo\\033\\\\'", 'Enter']);
        await new Promise(resolve => setTimeout(resolve, 200));
        return watcher.status(paneId)?.state === 'working';
      }, 'the working report');
      expect(watcher.status(paneId)).toMatchObject({ state: 'working', app: 'demo' });

      execFileSync('tmux', ['send-keys', '-t', paneId, "printf '\\033]7501;state=blocked:kind=question:app=demo\\007'", 'Enter']);
      await until(() => watcher.status(paneId)?.state === 'blocked', 'the BEL-terminated blocked report');

      execFileSync('tmux', ['kill-session', '-t', '=ps-live']);
      await until(() => watcher.status(paneId) === null, 'the blocked status to end with the pane');
    } finally {
      await watcher.close();
      try { execFileSync('tmux', ['kill-server'], { stdio: 'pipe' }); } catch (error) {
        if (!/no server running|error connecting/.test(String(error.stderr))) throw error;
      }
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
