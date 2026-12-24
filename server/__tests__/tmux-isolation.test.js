/**
 * The suite is often run by an agent inside a CodeDeck terminal, where TMUX names the tmux server
 * that holds every open terminal. Live tests call `tmux kill-server`, so nothing in the suite may
 * start with a way to that server: a test that times out keeps running beside the next one, and its
 * `finally` puts the starting environment back while the other test is still using tmux.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nested = process.env.CODEDECK_TMUX_ISOLATION_NESTED === '1';
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

describe('tmux isolation of the suite', () => {
  it('starts every test without TMUX and with a private TMUX_TMPDIR', () => {
    expect(process.env.TMUX).toBeUndefined();
    expect(process.env.TMUX_TMPDIR).toMatch(/\/cdt-[^/]+$/);
  });

  it.runIf(nested)('kills only its own server with the environment it starts with', () => {
    // No server runs in the private folder, so tmux may answer with an error; the outer test checks the effect.
    spawnSync('tmux', ['kill-server'], { stdio: 'pipe' });
  });

  // tmux itself takes the owner's server when it cannot resolve TMUX_TMPDIR, and says nothing.
  describe.skipIf(!hasTmux)('with a tmux folder that tmux cannot use', () => {
    const ask = folder => {
      const env = { ...process.env, TMUX_TMPDIR: folder };
      if (folder === undefined) delete env.TMUX_TMPDIR;
      return spawnSync('tmux', ['display-message', '-p', '#{socket_path}'], { env, encoding: 'utf8' });
    };

    it.each([['is missing', () => '/tmp/cdt-missing/none'], ['is named by its volume', () => {
      const { dev, ino } = statSync(process.env.TMUX_TMPDIR);
      return `/.vol/${dev}/${ino}`;
    }]])('reaches no other server when it %s', (_name, folder) => {
      const { status, stdout, stderr } = ask(folder());
      expect([status, stdout]).toEqual([1, '']);
      expect(stderr).toContain(folder());
    });

    it('refuses to run without one', () => {
      const { status, stdout, stderr } = ask(undefined);
      expect([status, stdout]).toEqual([1, '']);
      expect(stderr).toContain('TMUX_TMPDIR');
    });
  });

  it.skipIf(nested || !hasTmux)('cannot reach the tmux server of the terminal it is run in', () => {
    const dir = mkdtempSync('/tmp/cd-owner-');
    const ownerEnv = { ...process.env, TMUX_TMPDIR: dir };
    delete ownerEnv.TMUX;
    const tmux = (...args) => execFileSync('tmux', args, { env: ownerEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
    try {
      tmux('new-session', '-d', '-s', 'owner');
      const TMUX = tmux('display-message', '-p', '#{socket_path},#{pid},0');
      const run = spawnSync(process.execPath, [path.join(serverDir, '../node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1', '__tests__/tmux-isolation.test.js'], {
        cwd: serverDir, env: { ...ownerEnv, TMUX, CODEDECK_TMUX_ISOLATION_NESTED: '1' }, encoding: 'utf8', timeout: 60000,
      });
      expect(tmux('list-sessions', '-F', '#{session_name}')).toBe('owner');
      expect(run.status, run.stdout + run.stderr).toBe(0);
    } finally {
      spawnSync('tmux', ['kill-server'], { env: ownerEnv, stdio: 'pipe' });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
});
