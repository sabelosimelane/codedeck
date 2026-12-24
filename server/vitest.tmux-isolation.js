/**
 * Gives the whole suite a tmux folder of its own, before any worker starts.
 *
 * TMUX wins over TMUX_TMPDIR in every tmux command, and inside a CodeDeck terminal it names the
 * server that holds all of the owner's terminals. A live test that hides it and puts it back in
 * `finally` is not enough: vitest leaves a timed-out test running beside the next one, so the
 * environment is put back under a test that then calls `tmux kill-server`. With nothing to put
 * back, no order of events reaches the owner's server.
 *
 * TMUX_TMPDIR alone is not enough either: when tmux cannot resolve that folder, it takes the default
 * server, the owner's, and says nothing. So the suite calls tmux through a small program of its own,
 * first on PATH, that names the socket with -S. tmux then uses that server or fails.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// A command that names a socket itself (-L or -S), or runs in a pane of a test's own server (TMUX), is left as it is.
const program = tmux => `#!/bin/sh
case "$1" in -L*|-S*) exec '${tmux}' "$@";; esac
[ -n "$TMUX" ] && exec '${tmux}' "$@"
if [ -z "$TMUX_TMPDIR" ]; then echo 'TMUX_TMPDIR is not set: a test must not use the default tmux server' >&2; exit 1; fi
folder="$TMUX_TMPDIR/tmux-${process.getuid()}"
if [ ! -d "$folder" ] && ! mkdir -m 700 "$folder"; then echo "No tmux server in $TMUX_TMPDIR" >&2; exit 1; fi
exec '${tmux}' -S "$folder/default" "$@"
`;

function installed() {
  const { status, stdout } = spawnSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' });
  return status === 0 ? stdout.trim() : null;
}

export default function isolateTmux() {
  // Short on purpose: macOS refuses a socket path over 104 bytes, and os.tmpdir() is long.
  const dir = mkdtempSync('/tmp/cdt-');
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  process.env.TMUX_TMPDIR = dir;
  const tmux = installed();
  if (tmux !== null) {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'tmux'), program(tmux));
    chmodSync(path.join(bin, 'tmux'), 0o755);
    process.env.PATH = bin + path.delimiter + process.env.PATH;
    execFileSync('tmux', ['-V'], { stdio: 'pipe' });
  }
  return () => {
    const env = { ...process.env, TMUX_TMPDIR: dir };
    delete env.TMUX;
    // An error here means that no test left a server behind in the folder.
    spawnSync('tmux', ['kill-server'], { env, stdio: 'pipe' });
    rmSync(dir, { recursive: true, force: true });
  };
}
