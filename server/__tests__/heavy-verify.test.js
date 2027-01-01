import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { tryHeavyVerify } from '../pipelines/heavy-verify.js';

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'heavy-verify-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('serializes one host across independent processes and recovers when its owner exits without cleanup', async () => {
  const source = new URL('../pipelines/heavy-verify.js', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { tryHeavyVerify } from ${JSON.stringify(source.href)};
    const release = tryHeavyVerify('local', process.argv[1]);
    // Keep the transaction reachable until this process exits, as the engine does.
    process.once('message', () => process.exit(release ? 1 : 2));
    process.send(Boolean(release));
  `, root], {stdio:['ignore','ignore','inherit','ipc']});
  const ended = once(child, 'exit');
  try {
    expect((await Promise.race([once(child, 'message'), ended]))[0]).toBe(true);
    expect(tryHeavyVerify('local', root)).toBeNull();
    const other = tryHeavyVerify('remote', root);
    expect(other).toBeTypeOf('function');
    other();
  } finally {
    if (child.connected) child.send('exit');
    await ended;
  }
  const release = tryHeavyVerify('local', root);
  expect(release).toBeTypeOf('function');
  expect(tryHeavyVerify('local', root)).toBeNull();
  release();
  tryHeavyVerify('local', root)();
});

it('rejects an invalid host or lock directory', () => {
  for (const host of [null, '', '  ', 3]) expect(() => tryHeavyVerify(host, root)).toThrow(/host/);
  // No default: a caller that names no directory would share the lock of the backend at work on this machine.
  for (const dir of [undefined, null, 'relative', '', 3]) expect(() => tryHeavyVerify('local', dir)).toThrow(/directory/);
});
