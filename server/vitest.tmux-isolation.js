/**
 * Gives the whole suite a tmux folder of its own, before any worker starts.
 *
 * TMUX wins over TMUX_TMPDIR in every tmux command, and inside a CodeDeck terminal it names the
 * server that holds all of the owner's terminals. A live test that hides it and puts it back in
 * `finally` is not enough: vitest leaves a timed-out test running beside the next one, so the
 * environment is put back under a test that then calls `tmux kill-server`. With nothing to put
 * back, no order of events reaches the owner's server.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';

export default function isolateTmux() {
  // Short on purpose: macOS refuses a socket path over 104 bytes, and os.tmpdir() is long.
  const dir = mkdtempSync('/tmp/cdt-');
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  process.env.TMUX_TMPDIR = dir;
  return () => {
    const env = { ...process.env, TMUX_TMPDIR: dir };
    delete env.TMUX;
    // An error here means that no test left a server behind in the folder.
    spawnSync('tmux', ['kill-server'], { env, stdio: 'pipe' });
    rmSync(dir, { recursive: true, force: true });
  };
}
