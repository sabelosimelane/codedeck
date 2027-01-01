import { beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';

const execFileSync = vi.fn();
const execFile = vi.fn();
const ptySpawn = vi.fn();

// The launches are faked here, so the names stay as they are; executable-path.test.js covers the lookup.
vi.mock('../executable-path.js', () => ({ executablePath: name => name }));
vi.mock('child_process', () => ({
  execFile,
  execFileSync,
}));

vi.mock('node-pty', () => ({
  spawn: ptySpawn,
}));

describe('createTerminalRuntime', () => {
  beforeEach(() => {
    execFile.mockReset();
    execFileSync.mockReset();
    ptySpawn.mockReset();
    ptySpawn.mockReturnValue({});
  });

  it.each([
    ['alternate', '1', ['capture-pane', '-p', '-t', 'demo-1']],
    ['primary', '0', ['capture-pane', '-p', '-S', '-70', '-t', 'demo-1']],
  ])('reads the visible %s agent screen', async (_mode, alternateOn, expectedArgs) => {
    execFileSync.mockImplementation((_cmd, args) => {
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') {
        if (args.at(-1).includes('alternate_on')) return `${alternateOn}\t0\t\t0\t0\t0\tblock\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0`;
        if (args.at(-1) === '#{pane_height}') return '30';
        return '80';
      }
      if (args[0] === 'capture-pane') return 'Question?\n';
      throw new Error(`unexpected ${args[0]}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    expect(runtime.captureAgentScreen('demo-1', 100)).toMatchObject({ data: 'Question?\r\n', historyGuaranteed: true });
    expect(execFileSync.mock.calls.find(([, args]) => args[0] === 'capture-pane')[1]).toEqual(expectedArgs);
  });

  it('reports an agent screen capture failure as untrustworthy', async () => {
    execFileSync.mockImplementation((_cmd, args) => {
      if (args[0] === '-V') return 'tmux 3.4';
      throw new Error('tmux failed');
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    expect(createTerminalRuntime('tmux').captureAgentScreen('demo-1', 100).historyGuaranteed).toBe(false);
  });

  it.each([
    ['gone after tmux kill', false, false],
    ['survivor force killed', true, false],
    ['survivor remains', true, true],
  ])('killAsync handles %s without signalling unrelated processes', async (_case, survivor, persists) => {
    const signals = [];
    let time = 0;
    let killed = false;
    execFileSync.mockImplementation((_cmd, args) => {
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'has-session') throw new Error("can't find session");
      if (args[0] === 'kill-session') return '';
      throw new Error(`unexpected sync ${args[0]}`);
    });
    execFile.mockImplementation((cmd, args, _options, cb) => {
      if (cmd === 'tmux' && args[0] === '-u' && args[1] === 'list-panes') cb(null, { stdout: '200\t/dev/pts/3\n', stderr: '' });
      else if (cmd === 'ps') cb(null, { stdout: '200 1 pts/3\n201 200 ??\n999 1 other\n', stderr: '' });
      else throw new Error(`unexpected async ${cmd}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    // A client CodeDeck kills ends like one whose tmux server died: the entry must say so first.
    let markedWhenKilled;
    const pty = { kill: vi.fn(() => { markedWhenKilled = entry.closedByCodeDeck; }) };
    const entry = { pty, closedByCodeDeck: false };
    const runtime = createTerminalRuntime('tmux', {
      now: () => time,
      sleep: async ms => { time += ms; },
      signalProcess: (pid, signal) => {
        signals.push([pid, signal]);
        if (signal === 'SIGKILL') { killed = true; return; }
        if (pid === 201 && survivor && (!killed || persists)) return;
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
      excludePids: [process.pid, process.ppid],
    });
    if (persists) {
      await expect(runtime.killAsync(entry, 'demo-1')).rejects.toThrow(/demo-1.*201/);
      expect(pty.kill).not.toHaveBeenCalled();
      expect(entry.closedByCodeDeck).toBe(false);
    } else {
      await runtime.killAsync(entry, 'demo-1');
      expect(pty.kill).toHaveBeenCalledOnce();
      expect(markedWhenKilled).toBe(true);
    }
    expect(signals.filter(([, signal]) => signal === 'SIGKILL')).toEqual(survivor ? [[201, 'SIGKILL']] : []);
    expect(signals.some(([pid]) => pid === 999)).toBe(false);
    // A bare tmux target prefix-matches: closing demo-1 would kill demo-15.
    expect(execFile.mock.calls.find(([cmd, args]) => cmd === 'tmux' && args[1] === 'list-panes')[1]).toEqual(['-u', 'list-panes', '-s', '-t', '=demo-1:', '-F', '#{pane_pid}\t#{pane_tty}']);
    expect(execFileSync.mock.calls.find(([, args]) => args[0] === 'kill-session')[1]).toEqual(['kill-session', '-t', '=demo-1']);
  });

  it('killAsync treats a missing session as closed without running ps or signalling pids', async () => {
    execFileSync.mockImplementation((_cmd, args) => {
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'kill-session') throw new Error("can't find session");
      throw new Error(`unexpected sync ${args[0]}`);
    });
    execFile.mockImplementation((_cmd, _args, _opts, cb) => cb(Object.assign(new Error("can't find session"), { stderr: "can't find session" })));
    const signalProcess = vi.fn();
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const pty = { kill: vi.fn() };
    await createTerminalRuntime('tmux', { signalProcess }).killAsync({ pty }, 'demo-1');
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(execFile.mock.calls.some(([cmd]) => cmd === 'ps')).toBe(false);
    expect(signalProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['absent after kill', null, false],
    ['already missing', "can't find session: demo-1", false],
    ['kill rejected', 'permission denied', true],
    ['still present', null, true],
  ])('closes tmux safely when %s', async (_case, killError, sessionRemains) => {
    const events = [];
    execFileSync.mockImplementation((_command, args) => {
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'kill-session') {
        events.push('kill-session');
        if (killError) throw Object.assign(new Error(killError), { stderr: killError });
        return '';
      }
      if (args[0] === 'has-session') {
        events.push('has-session');
        if (sessionRemains) return '';
        throw new Error("can't find session");
      }
      throw new Error(`unexpected tmux command ${args[0]}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const entry = { closedByCodeDeck: false, pty: { kill: vi.fn(() => events.push(entry.closedByCodeDeck ? 'pty' : 'pty, unmarked')) } };
    const close = () => createTerminalRuntime('tmux').kill(entry, 'demo-1');
    if (killError === 'permission denied') expect(close).toThrow(/demo-1.*permission denied/);
    else if (sessionRemains) expect(close).toThrow(/demo-1.*still exists/);
    else expect(close).not.toThrow();
    expect(entry.pty.kill).toHaveBeenCalledTimes(killError === 'permission denied' || sessionRemains ? 0 : 1);
    expect(events[0]).toBe('kill-session');
    expect(events).not.toContain('pty, unmarked');
    expect(entry.closedByCodeDeck).toBe(entry.pty.kill.mock.calls.length === 1);
    if (!killError) expect(events.slice(0, 2)).toEqual(['kill-session', 'has-session']);
  });

  it('keeps tmux unavailable instead of falling back to raw pty', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command === 'tmux' && args[0] === '-V') throw new Error('tmux missing');
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    });

    const {
      createTerminalRuntime,
      getTerminalRuntimeStatus,
      TERMINAL_RUNTIME_BLOCKED_MESSAGE,
    } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.type).toBe('tmux');
    expect(runtime.isAvailable()).toBe(false);
    expect(getTerminalRuntimeStatus(runtime)).toMatchObject({
      terminalRuntime: 'tmux',
      terminalRuntimeContract: 'tmux_required',
      tmuxAvailable: false,
      terminalCreationAllowed: false,
      terminalRuntimeBlockedReason: 'missing_tmux',
      terminalRuntimeBlockedMessage: TERMINAL_RUNTIME_BLOCKED_MESSAGE,
    });
    expect(() => runtime.spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' })).toThrow(TERMINAL_RUNTIME_BLOCKED_MESSAGE);
    expect(ptySpawn).not.toHaveBeenCalled();
  });

  it('ignores explicit pty mode requests and still uses the tmux runtime contract', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command === 'tmux' && args[0] === '-V') return 'tmux 3.4';
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('pty');

    expect(runtime.type).toBe('tmux');
    expect(runtime.isAvailable()).toBe(true);
  });

  it('blocks terminal creation when the PTY spawn probe fails even if tmux is installed', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command === 'tmux' && args[0] === '-V') return 'tmux 3.6a';
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
    });
    ptySpawn.mockImplementation(() => {
      throw new Error('posix_spawnp failed.');
    });

    const { createTerminalRuntime, getTerminalRuntimeStatus } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(getTerminalRuntimeStatus(runtime)).toMatchObject({
      terminalRuntime: 'tmux',
      terminalRuntimeContract: 'tmux_required',
      tmuxAvailable: true,
      ptySpawnAvailable: false,
      terminalCreationAllowed: false,
      terminalRuntimeBlockedReason: 'pty_spawn_failed',
      terminalRuntimeBlockedMessage: expect.stringContaining('posix_spawnp failed'),
    });
  });

  it('reads the live cwd from tmux for tmux-backed sessions', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') return '/tmp/live\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionCwd({ cwd: '/tmp/original' }, 'demo-1')).toBe('/tmp/live');
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['display-message', '-p', '-t', 'demo-1', '#{pane_current_path}'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it('reports a non-shell foreground tmux command as running', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\tnpm\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return 'running tests without output\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'running',
      foregroundCommand: 'npm',
      executionReason: 'foreground_command',
    });
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['-u', 'list-panes', '-t', 'demo-1:0', '-F', '#{pane_index}\t#{pane_current_command}\t#{pane_dead}\t#{window_activity}\t#{pane_current_path}'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it('classifies the lowest pane as main and a live Claude pane as delegated', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `1\t2.1.321\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n0\t2.1.321\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return args.at(-1).endsWith('.0')
        ? '✻ Baked for 24s · done 22:05\n────────────────────\n❯\n────────────────────\n  dev ~/work/demo Opus 5.5\n'
        : '✽ Hatching… (17s · ↓ 88 tokens)\n────────────────────\n❯\n────────────────────\n  dev ~/work/demo Opus 5.5\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({ executionStatus: 'running', executionReason: 'agent_delegated', backgroundAgents: 1 });
  });

  it('reads every pane through the async local probe', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const snapshot = vi.fn();
    execFile.mockImplementation((command, args, options, callback) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-u' && args[1] === 'list-panes') return callback(null, { stdout: `0\t2.1.321\t0\t${nowSeconds}\t/tmp\t22222222-2222-4222-8222-222222222222\t%4\n1\t2.1.321\t0\t${nowSeconds}\t/tmp\t22222222-2222-4222-8222-222222222222\t%5\n`, stderr: '' });
      if (args[0] === 'capture-pane') return callback(null, { stdout: args.at(-1).endsWith('.0')
        ? '✻ Baked for 24s · done 22:05\n❯\n  dev ~/work/demo Opus 5.5\n'
        : '✽ Hatching… (17s · ↓ 88 tokens)\n❯\n  dev ~/work/demo Opus 5.5\n', stderr: '' });
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    expect(await runtime.getSessionExecutionStateAsync('demo-1', { onSnapshot: snapshot })).toMatchObject({ executionReason: 'agent_delegated', backgroundAgents: 1, incarnationId: '22222222-2222-4222-8222-222222222222' });
    expect(snapshot).toHaveBeenCalledWith(expect.stringContaining('Baked for 24s'));
    expect(execFile.mock.calls.filter(([, args]) => args[0] === 'capture-pane')).toHaveLength(2);
  });

  it('pipes the main pane for program status and lets its report decide, and reads the screen when the pipe fails', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    execFile.mockImplementation((command, args, options, callback) => {
      if (args[0] === '-u' && args[1] === 'list-panes') return callback(null, { stdout: `1\topencode\t0\t${nowSeconds}\t/tmp\t22222222-2222-4222-8222-222222222222\t%9\n0\topencode\t0\t${nowSeconds}\t/tmp\t22222222-2222-4222-8222-222222222222\t%8\n`, stderr: '' });
      if (args[0] === 'capture-pane') return callback(null, { stdout: '┃\nBuild · Model · ctrl+p menu\n', stderr: '' });
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
    const ensured = [];
    const programStatus = {
      ensure: vi.fn(async paneId => { ensured.push(paneId); }),
      status: vi.fn(() => ({ state: 'blocked', kind: 'question', progress: null, app: 'opencode', title: null, msg: null, at: 1 })),
      agentGone: vi.fn(),
    };
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux', { programStatus });
    expect(await runtime.getSessionExecutionStateAsync('demo-1')).toMatchObject({ executionReason: 'agent_needs_input', statusSource: 'program' });
    expect(ensured).toEqual(['%8']);
    expect(programStatus.status).toHaveBeenCalledWith('%8');

    programStatus.ensure.mockRejectedValueOnce(new Error('no tmux pipe'));
    programStatus.status.mockReturnValueOnce(null);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runtime.getSessionExecutionStateAsync('demo-1')).toMatchObject({ executionReason: 'agent_prompt_idle', statusSource: 'screen' });
    expect(errors).toHaveBeenCalledWith(expect.stringMatching(/could not pipe pane %8 of session demo-1: no tmux pipe/));
    errors.mockRestore();
  });

  it('ends the main pane\'s reported status when no agent is in front', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    execFile.mockImplementation((command, args, options, callback) => {
      if (args[0] === '-u' && args[1] === 'list-panes') return callback(null, { stdout: `0\tzsh\t0\t${nowSeconds}\t/tmp\t22222222-2222-4222-8222-222222222222\t%8\n`, stderr: '' });
      if (args[0] === 'capture-pane') return callback(null, { stdout: 'dev@host demo %\n', stderr: '' });
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
    const programStatus = { ensure: vi.fn(async () => {}), status: vi.fn(() => null), agentGone: vi.fn() };
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    await createTerminalRuntime('tmux', { programStatus }).getSessionExecutionStateAsync('demo-1');
    expect(programStatus.agentGone).toHaveBeenCalledWith('%8');
  });

  it.each([
    ['no pane id', '0\tzsh\t0\t1\t/tmp\n', /pane_id/],
    ['a pane id that is not a tmux id', '0\tzsh\t0\t1\t/tmp\t\tpane\n', /pane_id/],
    ['no incarnation field', '0\tzsh\t0\t1\t%8\n', /incarnation/],
    ['an incarnation that is not a UUID', '0\tzsh\t0\t1\t/tmp\tolder\t%8\n', /incarnation/],
  ])('refuses a local pane listing with %s', async (_, raw, message) => {
    const { parseLocalPaneListing } = await import('../terminal-runtime.js');
    expect(() => parseLocalPaneListing(raw)).toThrow(message);
  });

  it('reads a session that was never given an incarnation as one without', async () => {
    const { parseLocalPaneListing } = await import('../terminal-runtime.js');
    expect(parseLocalPaneListing('0\tzsh\t0\t1\t/tmp\t\t%8\n')).toMatchObject({ paneIds: ['%8'], incarnationId: null, panes: [{ paneCurrentPath: '/tmp' }] });
  });

  it('keeps a working agent CLI pane running even when its prompt line is visible', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\tnode\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return [
        '• Working (34s • esc to interrupt)',
        '',
        '› Summarize recent commits',
        '',
        '  gpt-5.5 medium · ~/git/beta/backend',
      ].join('\n');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'running',
      foregroundCommand: 'node',
      executionReason: 'agent_working',
    });
  });

  it('keeps a Codex CLI pane running while it waits on a background terminal', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\tnode\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return [
        '• Full verification is still running. The earlier targeted suites passed.',
        '',
        '• Waiting for background terminal (15m 02s • esc to interrupt) · 1 background terminal running',
        '  └ ./mvnw verify',
        '',
        '› Summarize recent commits',
        '',
        '  gpt-5.5 medium · ~/git/beta/backend',
      ].join('\n');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'running',
      foregroundCommand: 'node',
      executionReason: 'agent_working',
    });
  });

  it('reports a completed agent CLI pane as idle when the prompt is visible', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\t2.1.114\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return [
        'Want me to also verify there are not other blocks?',
        '',
        '───────────────────────────────────────────────────────────',
        '❯',
        '───────────────────────────────────────────────────────────',
        '  dev ~/git/alpha/backend Opus 4.7',
      ].join('\n');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'idle',
      foregroundCommand: '2.1.114',
      executionReason: 'agent_prompt_idle',
    });
  });

  it('reports an idle Codex CLI pane as idle when the input prompt is visible', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\tnode\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return [
        'Remaining risk: I did not run a live browser/API smoke',
        '',
        '',
        '› Summarize recent commits',
        '',
        '  gpt-5.5 medium · ~/git/alpha/backend',
      ].join('\n');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'idle',
      foregroundCommand: 'node',
      executionReason: 'agent_prompt_idle',
    });
  });

  it('reports an interactive shell foreground tmux command as idle', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') return `0\tzsh\t0\t${Math.floor(Date.now() / 1000)}\t/tmp\n`;
      if (args[0] === 'capture-pane') return 'dev@host backend %\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'idle',
      foregroundCommand: 'zsh',
      executionReason: 'shell_prompt',
    });
  });

  it('reports unknown execution state when tmux foreground lookup fails', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === '-u' && args[1] === 'list-panes') throw new Error('tmux not reachable');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionExecutionState('demo-1')).toMatchObject({
      executionStatus: 'unknown',
      foregroundCommand: null,
      executionReason: 'tmux_lookup_failed',
      agentCli: null,
      backgroundAgents: 0,
      backgroundShells: 0,
      needsInput: false,
    });
  });

  it('can resize a durable tmux session window before reconnect snapshot capture', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'resize-window') return '';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    runtime.resizeSession('demo-1', 80, 24);

    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['resize-window', '-t', 'demo-1:0', '-x', '80', '-y', '24'],
      { stdio: 'pipe' }
    );
  });

  it('reads the size a durable tmux session has', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'display-message') return '132x41\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionSize('demo-1')).toEqual({ cols: 132, rows: 41 });
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['display-message', '-p', '-t', 'demo-1:0', '#{window_width}x#{window_height}'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it.each([
    ['', 'window_width'], ['widex41', 'window_width'], ['0x41', 'window_width'], ['13.5x41', 'window_width'],
    ['132x', 'window_height'], ['132', 'window_height'], ['132x-1', 'window_height'], ['132x41x2', 'window_height'],
  ])('refuses a session size that tmux gives as "%s"', async (answer, field) => {
    execFileSync.mockImplementation((command, args) => {
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'display-message') return `${answer}\n`;
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(() => runtime.getSessionSize('demo-1')).toThrow(`tmux session size field ${field}: must be a whole number of at least 1`);
  });

  it('falls back to the stored cwd when tmux cwd lookup fails', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') throw new Error('tmux not reachable');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionCwd({ cwd: '/tmp/original' }, 'demo-1')).toBe('/tmp/original');
  });

  it('sets the tmux window history limit before creating a new session so the first pane keeps the full snapshot window', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'has-session') throw new Error('missing session');
      if (args[0] === 'show-environment') return '';
      if (args[0] === 'new-session') return '';
      if (args[0] === 'set-option') return '';
      if (args[0] === 'set-window-option') return '';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime, TERMINAL_SNAPSHOT_WINDOW_LINES } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    runtime.spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' });

    const globalHistoryIndex = execFileSync.mock.calls.findIndex(([, args]) => (
      args[0] === 'set-window-option'
      && args[1] === '-g'
      && args[2] === 'history-limit'
      && args[3] === String(TERMINAL_SNAPSHOT_WINDOW_LINES)
    ));
    const newSessionIndex = execFileSync.mock.calls.findIndex(([, args]) => args[0] === 'new-session');

    expect(globalHistoryIndex).toBeGreaterThanOrEqual(0);
    expect(newSessionIndex).toBeGreaterThan(globalHistoryIndex);
  });

  it('keeps a Claude host session environment out of new terminals, in the tmux server and in a cold start', async () => {
    const before = { ...process.env };
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
    process.env.CLAUDECODE = '1';
    try {
      execFileSync.mockImplementation((command, args) => {
        if (args[0] === '-V') return 'tmux 3.4';
        if (args[0] === 'has-session') throw new Error('missing session');
        if (args[0] === 'show-environment') return 'PATH=/usr/bin\nCLAUDECODE=1\nCLAUDE_CODE_ENTRYPOINT=claude-desktop\n-CLAUDE_CODE_SESSION_ID\nCLAUDE_CONFIG_DIR=/tmp/alt\n';
        return '';
      });
      const { createTerminalRuntime } = await import('../terminal-runtime.js');
      createTerminalRuntime('tmux').spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' });
      const calls = execFileSync.mock.calls.map(([, args]) => args);
      const unset = calls.filter(args => args[0] === 'set-environment').map(args => args.join(' '));
      expect(unset).toEqual(['set-environment -g -u CLAUDECODE', 'set-environment -g -u CLAUDE_CODE_ENTRYPOINT']);
      const newSessionIndex = calls.findIndex(args => args[0] === 'new-session');
      expect(newSessionIndex).toBeGreaterThan(calls.findIndex(args => args[0] === 'set-environment'));
      const options = execFileSync.mock.calls[newSessionIndex][2];
      expect(options.env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
      expect(options.env).not.toHaveProperty('CLAUDECODE');
      expect(options.env.PATH).toBe(process.env.PATH);
    } finally {
      process.env = before;
    }
  });

  it('still creates a new tmux session when global history options fail before a tmux server exists', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'has-session') throw new Error('missing session');
      if (args[0] === 'show-environment') return '';
      if (args[0] === 'new-session') return '';
      if (args[0] === 'set-option') return '';
      if (args[0] === 'set-window-option') {
        if (args[1] === '-g') {
          throw new Error('error connecting to /private/tmp/tmux-502/default (No such file or directory)');
        }
        return '';
      }
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(() => runtime.spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' })).not.toThrow();
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      [
        'new-session', '-d',
        '-s', 'demo-1',
        '-c', '/tmp/demo',
        '-x', '120',
        '-y', '30',
      ],
      expect.objectContaining({ stdio: 'pipe' })
    );
    expect(ptySpawn).toHaveBeenCalledWith('tmux', ['-T', 'hyperlinks', 'attach-session', '-t', 'demo-1'], {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: homedir(),
    });
  });

  it('never recreates a Worker turn lost between the socket check and tmux attach', async () => {
    execFileSync.mockImplementation((_command, args) => {
      if (args[0] === 'has-session') throw new Error('no such session');
      return args[0] === '-V' ? 'tmux 3.4' : '';
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    expect(() => runtime.spawn({ cwd: '/tmp', cols: 120, rows: 30, sessionId: 'app-1-worker-m12-1234abcd' })).toThrow(/Worker.*ended/);
    expect(execFileSync.mock.calls.some(([, args]) => args[0] === 'new-session')).toBe(false);
  });

  it('attaches from the home folder, so a terminal whose own folder was removed can still be attached', async () => {
    execFileSync.mockImplementation((_command, args) => (args[0] === '-V' ? 'tmux 3.4' : ''));
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    createTerminalRuntime('tmux').spawn({ cwd: '/tmp/worktrees/removed-after-merge', cols: 120, rows: 30, sessionId: 'demo-1' });
    expect(execFileSync.mock.calls.some(([, args]) => args[0] === 'new-session')).toBe(false);
    const attach = ptySpawn.mock.calls.find(([command]) => command === 'tmux');
    expect(attach[1]).toEqual(['-T', 'hyperlinks', 'attach-session', '-t', 'demo-1']);
    expect(attach[2].cwd).toBe(homedir());
  });

  it('enables tmux mouse mode so wheel scrolling works in the terminal', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'has-session') throw new Error('missing session');
      if (args[0] === 'show-environment') return '';
      if (args[0] === 'new-session') return '';
      if (args[0] === 'set-option') return '';
      if (args[0] === 'set-window-option') return '';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    runtime.spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' });

    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['set-option', '-t', 'demo-1', 'mouse', 'on'],
      { stdio: 'pipe' }
    );
  });

  it('does not expose legacy tmux history helpers that used to drive copy-mode scrolling', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.getSessionScrollback).toBeUndefined();
    expect(runtime.scrollSessionHistory).toBeUndefined();
  });

  it('captures authoritative snapshots capped to the most recent 10,000 lines', async () => {
    const snapshotLines = Array.from({ length: 10020 }, (_, index) => `line ${index + 1}`).join('\n');

    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') return '40\n';
      if (args[0] === 'capture-pane') return snapshotLines;
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime, TERMINAL_SNAPSHOT_WINDOW_LINES } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    expect(snapshot.windowLines).toBe(TERMINAL_SNAPSHOT_WINDOW_LINES);
    expect(snapshot.lineCount).toBe(TERMINAL_SNAPSHOT_WINDOW_LINES);
    expect(snapshot.data.startsWith('line 21\r\n')).toBe(true);
    expect(snapshot.data.endsWith('line 10020\r\n')).toBe(true);
    expect(snapshot.historyGuaranteed).toBe(true);
    expect(snapshot.historyWarningReason).toBeNull();
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['capture-pane', '-p', '-S', '-9960', '-t', 'demo-1'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it('truncates primary-screen rows to the current pane width so restored scrollback does not wrap in xterm', async () => {
    // Historical tmux scrollback is stored at its original render width. When
    // the pane was rendered wider than it is now (e.g. the user resized the
    // browser pane narrower), capture-pane still returns those historical rows
    // at their original wide length. Writing rows wider than xterm.cols causes
    // xterm to auto-wrap each one, stamping a visible column of box-border
    // remnants down the right edge of the viewport.
    const paneWidth = 40;
    const wideRow = '│ content that exceeds the current pane width │';
    const capturedOutput = `${wideRow}\n${wideRow}\n`;

    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') {
        const format = args[args.length - 1];
        if (format === '#{pane_height}') return '20\n';
        if (format === '#{pane_width}') return `${paneWidth}\n`;
        // Default pane-state query — primary screen, no special modes.
        return '0\t0\t\t0\t0\t1\tblock\t0\t0\t0\t0\t1\t0\t0\t0\t0\t0\t0\t0\t0\n';
      }
      if (args[0] === 'capture-pane') return capturedOutput;
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    const rows = snapshot.data.split('\r\n').filter(Boolean);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(paneWidth);
    }
  });

  it('clamps primary-screen rows by terminal display cells rather than UTF-16 code units', async () => {
    // pane_width is a terminal cell count, not a string length. CJK glyphs,
    // most emoji and Hangul syllables occupy two cells each, while combining
    // marks and variation selectors are zero-width. If we truncate by
    // String.prototype length/slice we let rows slip past the pane width
    // (wide chars) or cut mid-grapheme (surrogate pairs, combining marks),
    // and the original right-edge wrap artifact returns.
    const paneWidth = 10; // 10 terminal cells
    // 7 Hiragana/CJK glyphs = 14 cells — more than double the pane width.
    // A naive slice(0, 10) would keep all 7 glyphs (they are 1 UTF-16 unit
    // each in the BMP), producing a 14-cell row that still wraps.
    const cjkRow = '日本語あいうえ';
    // Combining-mark + wide mix: base 'e' + combining acute, then a rocket
    // emoji (surrogate pair, 2 cells). Grapheme-aware truncation must keep
    // each cluster intact rather than splitting the surrogate pair.
    const mixedRow = `e${String.fromCodePoint(0x0301)}🚀 rocket-padded-so-it-is-wider-than-pane`;

    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') {
        const format = args[args.length - 1];
        if (format === '#{pane_height}') return '20\n';
        if (format === '#{pane_width}') return `${paneWidth}\n`;
        return '0\t0\t\t0\t0\t1\tblock\t0\t0\t0\t0\t1\t0\t0\t0\t0\t0\t0\t0\t0\n';
      }
      if (args[0] === 'capture-pane') return `${cjkRow}\n${mixedRow}\n`;
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    const rows = snapshot.data.split('\r\n').filter(Boolean);
    expect(rows.length).toBe(2);

    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const measureCells = (text) => {
      let cells = 0;
      for (const { segment } of segmenter.segment(text)) {
        const cp = segment.codePointAt(0);
        const isWide = (
          (cp >= 0x1100 && cp <= 0x115F)
          || (cp >= 0x2E80 && cp <= 0x303E)
          || (cp >= 0x3041 && cp <= 0x33FF)
          || (cp >= 0x3400 && cp <= 0x4DBF)
          || (cp >= 0x4E00 && cp <= 0x9FFF)
          || (cp >= 0xA000 && cp <= 0xA4CF)
          || (cp >= 0xAC00 && cp <= 0xD7A3)
          || (cp >= 0xF900 && cp <= 0xFAFF)
          || (cp >= 0xFE30 && cp <= 0xFE4F)
          || (cp >= 0xFF00 && cp <= 0xFF60)
          || (cp >= 0xFFE0 && cp <= 0xFFE6)
          || (cp >= 0x1F300 && cp <= 0x1F64F)
          || (cp >= 0x1F680 && cp <= 0x1F6FF)
          || (cp >= 0x1F900 && cp <= 0x1F9FF)
          || (cp >= 0x1FA00 && cp <= 0x1FAFF)
          || (cp >= 0x20000 && cp <= 0x2FFFD)
          || (cp >= 0x30000 && cp <= 0x3FFFD)
        );
        cells += isWide ? 2 : 1;
      }
      return cells;
    };

    // Every restored row must fit inside the live pane — measured in cells.
    for (const row of rows) {
      expect(measureCells(row)).toBeLessThanOrEqual(paneWidth);
    }

    // The mixed row must not lose surrogate pair halves during truncation.
    // If any codepoint above the BMP (e.g. the rocket emoji) survives, both
    // UTF-16 code units must appear together.
    for (const row of rows) {
      for (let i = 0; i < row.length; i += 1) {
        const code = row.charCodeAt(i);
        if (code >= 0xD800 && code <= 0xDBFF) {
          // high surrogate — next code unit must be a low surrogate
          const next = row.charCodeAt(i + 1);
          expect(next).toBeGreaterThanOrEqual(0xDC00);
          expect(next).toBeLessThanOrEqual(0xDFFF);
          i += 1;
        }
      }
    }
  });

  it('captures alternate-screen snapshots with terminal state metadata for modeful restores', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'display-message' && args[4] === '#{alternate_on}\t#{pane_in_mode}\t#{pane_mode}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{cursor_shape}\t#{cursor_blinking}\t#{cursor_very_visible}\t#{insert_flag}\t#{origin_flag}\t#{wrap_flag}\t#{keypad_flag}\t#{keypad_cursor_flag}\t#{mouse_standard_flag}\t#{mouse_button_flag}\t#{mouse_all_flag}\t#{mouse_utf8_flag}\t#{mouse_sgr_flag}\t#{bracketed_paste_flag}') {
        return '1\t0\t\t4\t2\t1\tbar\t0\t0\t0\t0\t1\t0\t1\t0\t0\t1\t0\t1\t1\n';
      }
      if (args[0] === 'capture-pane') return '\x1b[32m~\x1b[39m\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    expect(snapshot).toMatchObject({
      data: '\x1b[32m~\x1b[39m\r\n',
      lineCount: 1,
      historyGuaranteed: true,
      terminalState: {
        screenMode: 'alternate',
        cursorX: 4,
        cursorY: 2,
        cursorShape: 'bar',
        cursorBlinking: false,
        keypadMode: false,
        applicationCursorKeys: true,
        mouseMode: 'all',
        mouseEncoding: 'sgr',
        bracketedPaste: true,
      },
    });
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['capture-pane', '-p', '-a', '-e', '-N', '-t', 'demo-1'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it('captures tmux mode screens instead of the primary pane buffer when the pane is in a tmux mode', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'display-message' && args[4] === '#{alternate_on}\t#{pane_in_mode}\t#{pane_mode}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{cursor_shape}\t#{cursor_blinking}\t#{cursor_very_visible}\t#{insert_flag}\t#{origin_flag}\t#{wrap_flag}\t#{keypad_flag}\t#{keypad_cursor_flag}\t#{mouse_standard_flag}\t#{mouse_button_flag}\t#{mouse_all_flag}\t#{mouse_utf8_flag}\t#{mouse_sgr_flag}\t#{bracketed_paste_flag}') {
        return '0\t1\tcopy-mode\t1\t3\t1\tblock\t1\t0\t0\t0\t1\t0\t0\t0\t0\t0\t0\t0\t0\n';
      }
      if (args[0] === 'capture-pane') return 'copy mode line\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    expect(snapshot).toMatchObject({
      data: 'copy mode line\r\n',
      lineCount: 1,
      terminalState: {
        screenMode: 'mode',
        paneMode: 'copy-mode',
      },
    });
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['capture-pane', '-p', '-M', '-e', '-N', '-t', 'demo-1'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });

  it('marks preserved history unavailable when tmux snapshot capture fails', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'display-message') return '40\n';
      if (args[0] === 'capture-pane') throw new Error('capture failed');
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const {
      createTerminalRuntime,
      TERMINAL_HISTORY_WARNING_MESSAGE_SNAPSHOT_UNAVAILABLE,
      TERMINAL_SNAPSHOT_WINDOW_LINES,
    } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');
    const snapshot = runtime.captureSessionSnapshot('demo-1');

    expect(snapshot).toEqual({
      data: '',
      lineCount: 0,
      windowLines: TERMINAL_SNAPSHOT_WINDOW_LINES,
      historyGuaranteed: false,
      historyWarningReason: 'snapshot_unavailable',
      historyWarningMessage: TERMINAL_HISTORY_WARNING_MESSAGE_SNAPSHOT_UNAVAILABLE,
    });
  });

  it('lists durable tmux session ids', async () => {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.4';
      if (args[0] === 'list-sessions') return 'demo-1\ndemo-3\n';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });

    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    const runtime = createTerminalRuntime('tmux');

    expect(runtime.listSessionIds()).toEqual(['demo-1', 'demo-3']);
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux',
      ['list-sessions', '-F', '#S'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  });
});

describe('terminal cell width helpers', () => {
  it('counts regional-indicator flag emojis as two cells', async () => {
    // Flag graphemes are two regional indicator codepoints (e.g. 🇿🇦 =
    // RI_Z + RI_A). Intl.Segmenter groups them into a single grapheme whose
    // first codepoint sits in the 0x1F1E6–0x1F1FF block. xterm renders that
    // grapheme as two cells (UAX #11 classifies regional indicators as
    // Wide), so the width helper must do the same or narrow-pane truncation
    // still lets flag-bearing rows overflow and wrap in the live viewport.
    const { measureTerminalCellWidth, truncateToTerminalCells } = await import('../terminal-runtime.js');
    expect(measureTerminalCellWidth('🇿🇦')).toBe(2);
    expect(measureTerminalCellWidth('🇺🇸')).toBe(2);
    // Two flags should be 4 cells and fit exactly in a 4-cell pane.
    expect(measureTerminalCellWidth('🇿🇦🇺🇸')).toBe(4);
    // In a 3-cell pane only the first flag fits; the second must be dropped
    // whole rather than sliced through the middle of a regional indicator.
    const truncated = truncateToTerminalCells('🇿🇦🇺🇸', 3);
    expect(measureTerminalCellWidth(truncated)).toBeLessThanOrEqual(3);
    expect(truncated).toBe('🇿🇦');
  });

  it('counts VS16-promoted emoji graphemes as two cells', async () => {
    const { measureTerminalCellWidth, truncateToTerminalCells } = await import('../terminal-runtime.js');
    const airplane = '\u2708\uFE0F';
    const checkbox = '\u2611\uFE0F';

    // These glyphs live in otherwise narrow blocks and only become emoji-width
    // when FE0F promotes them to emoji presentation.
    expect(measureTerminalCellWidth(airplane)).toBe(2);
    expect(measureTerminalCellWidth(checkbox)).toBe(2);

    const truncated = truncateToTerminalCells(`${airplane}${checkbox}`, 3);
    expect(measureTerminalCellWidth(truncated)).toBeLessThanOrEqual(3);
    expect(truncated).toBe(airplane);
  });

  it('counts keycap emoji graphemes as two cells', async () => {
    const { measureTerminalCellWidth, truncateToTerminalCells } = await import('../terminal-runtime.js');
    const oneKeycap = '\u0031\uFE0F\u20E3';
    const twoKeycap = '\u0032\uFE0F\u20E3';

    expect(measureTerminalCellWidth(oneKeycap)).toBe(2);
    expect(measureTerminalCellWidth(twoKeycap)).toBe(2);

    const truncated = truncateToTerminalCells(`${oneKeycap}${twoKeycap}`, 3);
    expect(measureTerminalCellWidth(truncated)).toBeLessThanOrEqual(3);
    expect(truncated).toBe(oneKeycap);
  });

  it('falls back to manual grapheme grouping when Intl.Segmenter is unavailable', async () => {
    const segmenterDescriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');

    vi.resetModules();
    Object.defineProperty(Intl, 'Segmenter', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      const { measureTerminalCellWidth, truncateToTerminalCells } = await import('../terminal-runtime.js');

      expect(measureTerminalCellWidth('🇿🇦')).toBe(2);
      expect(measureTerminalCellWidth('\u2708\uFE0F')).toBe(2);
      expect(measureTerminalCellWidth('\u0031\uFE0F\u20E3')).toBe(2);

      const truncated = truncateToTerminalCells('🇿🇦\u2708\uFE0F\u0031\uFE0F\u20E3', 5);
      expect(measureTerminalCellWidth(truncated)).toBeLessThanOrEqual(5);
      expect(truncated).toBe('🇿🇦\u2708\uFE0F');
    } finally {
      vi.resetModules();
      if (segmenterDescriptor) {
        Object.defineProperty(Intl, 'Segmenter', segmenterDescriptor);
      } else {
        Reflect.deleteProperty(Intl, 'Segmenter');
      }
    }
  });

  it('counts BMP emoji-presentation codepoints below U+1F000 as two cells', async () => {
    // Unicode EAW (UAX #11) classifies scattered codepoints in the 0x23xx,
    // 0x25xx, 0x26xx, 0x27xx and 0x2Bxx blocks as Wide — xterm renders them
    // as two cells. A width table that only covers the contiguous 0x1Fxxx
    // emoji planes still lets rows containing status glyphs (✅/❌/⏳) or
    // sports/weather/zodiac emoji (⚽/⛄/♈) exceed pane_width after truncate,
    // which reopens the right-edge wrap regression for any shell that prints
    // those characters in progress output or prompt decorations.
    const { measureTerminalCellWidth, truncateToTerminalCells } = await import('../terminal-runtime.js');

    const wideSamples = [
      '\u231A',   // ⌚ watch
      '\u231B',   // ⌛ hourglass
      '\u23F0',   // ⏰ alarm clock
      '\u23F3',   // ⏳ hourglass with flowing sand
      '\u25FD',   // ◽ white medium small square
      '\u2614',   // ☔ umbrella with rain
      '\u2648',   // ♈ Aries
      '\u267F',   // ♿ wheelchair symbol
      '\u2693',   // ⚓ anchor
      '\u26A1',   // ⚡ high voltage
      '\u26BD',   // ⚽ soccer ball
      '\u26C4',   // ⛄ snowman without snow
      '\u26D4',   // ⛔ no entry
      '\u26F5',   // ⛵ sailboat
      '\u2705',   // ✅ white heavy check mark
      '\u270A',   // ✊ raised fist
      '\u2728',   // ✨ sparkles
      '\u274C',   // ❌ cross mark
      '\u2753',   // ❓ question mark
      '\u2757',   // ❗ heavy exclamation mark
      '\u2795',   // ➕ heavy plus sign
      '\u27B0',   // ➰ curly loop
      '\u2B1B',   // ⬛ black large square
      '\u2B50',   // ⭐ white medium star
      '\u2B55',   // ⭕ heavy large circle
    ];
    for (const glyph of wideSamples) {
      expect(measureTerminalCellWidth(glyph)).toBe(2);
    }

    // A '✅ OK' row measures 2 + 1 + 1 + 1 = 5 cells. In a 4-cell pane it has
    // to lose the trailing 'K' (or more) to fit — but only if ✅ is actually
    // measured as two cells. With the buggy 1-cell accounting the whole row
    // survives truncation and stays 4 visible string characters = 5 cells.
    const truncated = truncateToTerminalCells('\u2705 OK', 4);
    expect(measureTerminalCellWidth(truncated)).toBeLessThanOrEqual(4);
  });
});

describe('createTerminalRuntime.createDetachedSession', () => {
  beforeEach(() => {
    execFile.mockReset();
    execFileSync.mockReset();
    ptySpawn.mockReset();
  });

  function tmuxWith({ exists = false } = {}) {
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'has-session') { if (exists && args[2] === '=demo-2') return ''; throw new Error('missing session'); }
      if (args[0] === 'new-session' || args[0] === 'show-environment' || args[0] === 'set-option' || args[0] === 'set-window-option') return '';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
  }

  it('creates a durable tmux session in the project folder without attaching a client', async () => {
    tmuxWith();
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    createTerminalRuntime('tmux').createDetachedSession({ cwd: '/tmp/demo', cols: 120, rows: 32, sessionId: 'demo-2' });
    expect(execFileSync).toHaveBeenCalledWith('tmux', ['new-session', '-d', '-s', 'demo-2', '-c', '/tmp/demo', '-x', '120', '-y', '32'], expect.objectContaining({ stdio: 'pipe' }));
    expect(execFileSync.mock.calls.some(([, args]) => args[0] === 'set-option')).toBe(true);
    expect(ptySpawn).not.toHaveBeenCalled();
  });

  it('refuses to adopt a tmux session that already exists under the reserved id', async () => {
    tmuxWith({ exists: true });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    expect(() => createTerminalRuntime('tmux').createDetachedSession({ cwd: '/tmp/demo', cols: 120, rows: 32, sessionId: 'demo-2' })).toThrow(/already exists/);
    expect(execFileSync.mock.calls.some(([, args]) => args[0] === 'new-session')).toBe(false);
  });

  it.each([
    [{ cwd: '', cols: 120, rows: 32, sessionId: 'demo-2' }, /cwd/],
    [{ cwd: '/tmp/demo', cols: 0, rows: 32, sessionId: 'demo-2' }, /cols/],
    [{ cwd: '/tmp/demo', cols: 120, rows: 1.5, sessionId: 'demo-2' }, /rows/],
    [{ cwd: '/tmp/demo', cols: 120, rows: 32, sessionId: ' ' }, /sessionId/],
  ])('rejects invalid detached session input %#', async (input, message) => {
    tmuxWith();
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    expect(() => createTerminalRuntime('tmux').createDetachedSession(input)).toThrow(message);
  });
});

describe('tmux session existence', () => {
  beforeEach(() => { execFile.mockReset(); execFileSync.mockReset(); ptySpawn.mockReset(); ptySpawn.mockReturnValue({}); });
  it('checks for the exact session, so demo-1 is not mistaken for a live demo-15', async () => {
    // tmux resolves a bare target by prefix; only "=name" is exact.
    execFileSync.mockImplementation((command, args) => {
      if (command !== 'tmux') throw new Error('unexpected command');
      if (args[0] === '-V') return 'tmux 3.6a';
      if (args[0] === 'has-session') { if (args[2] === 'demo-1') return ''; throw new Error("can't find session"); }
      if (['new-session', 'show-environment', 'set-option', 'set-window-option'].includes(args[0])) return '';
      throw new Error(`unexpected tmux args: ${args.join(' ')}`);
    });
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    createTerminalRuntime('tmux').spawn({ cwd: '/tmp/demo', cols: 120, rows: 30, sessionId: 'demo-1' });
    expect(execFileSync).toHaveBeenCalledWith('tmux', ['has-session', '-t', '=demo-1'], { stdio: 'pipe' });
    expect(execFileSync.mock.calls.some(([, args]) => args[0] === 'new-session')).toBe(true);
  });
});

describe('createTerminalRuntime.getSessionActivityAsync', () => {
  beforeEach(() => { execFile.mockReset(); execFileSync.mockReset(); });
  it('reads the exact session\'s last activity from tmux in milliseconds', async () => {
    execFile.mockImplementation((command, args, options, callback) => callback(null, { stdout: '1794300000\n', stderr: '' }));
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    expect(await createTerminalRuntime('tmux').getSessionActivityAsync('Equinox Local-15')).toBe(1794300000000);
    expect(execFile.mock.calls[0].slice(0, 2)).toEqual(['tmux', ['display-message', '-p', '-t', '=Equinox_Local-15:', '#{session_activity}']]);
  });
  it('rejects unparseable tmux output', async () => {
    execFile.mockImplementation((command, args, options, callback) => callback(null, { stdout: 'n/a', stderr: '' }));
    const { createTerminalRuntime } = await import('../terminal-runtime.js');
    await expect(createTerminalRuntime('tmux').getSessionActivityAsync('demo-1')).rejects.toThrow(/activity/);
  });
});
