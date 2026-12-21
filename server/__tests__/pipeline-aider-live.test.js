import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { findAgentProfile } from '../agent-profiles/index.js';
import { shellQuote } from '../command-runner.js';
import { createTerminalRuntime } from '../terminal-runtime.js';
import { attachBackgroundSession } from '../ws-handler.js';

const adapter = fileURLToPath(new URL('../../scripts/aider-workflow.py', import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// This verifies the real Aider binary, configured model and CodeDeck terminal workflow.
// Run explicitly because it uses the configured provider's live inference.
it.skipIf(process.env.CODEDECK_LIVE_AIDER !== '1')('completes a real Aider edit and shell verification without input', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cd-aider-live-'));
  const checkout = path.join(root, 'repo');
  const tmuxDir = path.join(root, 'tmux');
  const previousTmp = process.env.TMUX_TMPDIR;
  const previousTmux = process.env.TMUX;
  mkdirSync(checkout);
  mkdirSync(tmuxDir);
  process.env.TMUX_TMPDIR = tmuxDir;
  delete process.env.TMUX;
  const git = args => execFileSync('git', ['-C', checkout, ...args], { stdio: 'pipe' });
  const terminal = 'codedeck-aider-live';
  const capture = () => execFileSync('tmux', ['capture-pane', '-p', '-J', '-t', terminal], { encoding: 'utf8' });
  const readTurn = () => {
    const lines = capture().split('\n');
    const foregroundCommand = execFileSync('tmux', ['display-message', '-p', '-t', terminal, '#{pane_current_command}'], { encoding: 'utf8' }).trim();
    return { lines, profile: findAgentProfile({ lines, foregroundCommand }) };
  };
  let attachment;
  try {
    writeFileSync(path.join(checkout, 'value.txt'), '17\n');
    writeFileSync(path.join(checkout, '.gitignore'), '.aider*\n');
    git(['init']);
    git(['config', 'user.name', 'CodeDeck smoke']);
    git(['config', 'user.email', 'codedeck-smoke@example.invalid']);
    git(['add', 'value.txt', '.gitignore']);
    git(['commit', '-m', 'Set initial value']);
    const runtime = createTerminalRuntime('tmux');
    runtime.createDetachedSession({ cwd: checkout, cols: 120, rows: 45, sessionId: terminal });
    attachment = attachBackgroundSession(terminal, new Map(), runtime, new Set(), { cwd: checkout });
    attachment.write(`command python3 ${shellQuote(adapter)} --model deepseek/deepseek-flash --reasoning-effort high --yes-always`);
    await delay(250);
    attachment.write('\r');
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const { profile, lines } = readTurn();
      if (profile?.id === 'aider' && profile.promptVisible(lines)) break;
      await delay(500);
    }
    const ready = readTurn();
    expect(ready.profile?.id).toBe('aider');
    expect(ready.profile?.promptVisible(ready.lines)).toBe(true);
    const statuses = [];
    attachment.observe(state => statuses.push(state.status));
    const workflow = attachment.workflow;
    workflow.start({
      requestId: 'aider-live-autonomy',
      command: 'Change the existing tracked value.txt from 17 to 42 using an Aider edit. Then run this actual shell command in a fenced bash block: test "$(cat value.txt)" = "42" && printf "%s\\n" "verified" > proof.txt && cat proof.txt. Read the returned command output before emitting your final signal. Finish only once the change and verification have succeeded. Do not request owner input for this task.',
      resetCommand: '/clear',
      maxIterations: 1,
    });
    while (Date.now() < deadline && workflow.snapshot().active) {
      const { lines, profile } = readTurn();
      const screen = lines.join('\n');
      const turn = profile?.read(lines)?.turn;
      if (turn === 'idle' || turn === 'working') workflow.observeTurn(turn, screen);
      workflow.replayScreen(screen);
      if (turn === 'needs_input' || workflow.snapshot().status === 'needs_input') {
        throw new Error('Aider requested owner input in an autonomous smoke workflow');
      }
      await delay(500);
    }
    expect(workflow.snapshot()).toMatchObject({ status: 'complete', error: null });
    expect(statuses).not.toContain('needs_input');
    expect(readFileSync(path.join(checkout, 'value.txt'), 'utf8')).toBe('42\n');
    expect(readFileSync(path.join(checkout, 'proof.txt'), 'utf8')).toBe('verified\n');
    console.log('Live Aider workflow completed with no input and independently verified both files.');
  } catch (error) {
    if (attachment) console.log(capture().split('\n').filter(line => /(?:Running |Tokens:|CDW:|CodeDeck Aider:|proof\.txt|exit \d+)/u.test(line)).slice(-12).join('\n'));
    throw error;
  } finally {
    attachment?.release();
    try { execFileSync('tmux', ['kill-server'], { stdio: 'pipe' }); } catch { /* already stopped */ }
    if (previousTmp === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = previousTmp;
    if (previousTmux === undefined) delete process.env.TMUX; else process.env.TMUX = previousTmux;
    rmSync(root, { recursive: true, force: true });
  }
}, 150_000);
