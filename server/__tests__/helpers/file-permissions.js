import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether taking a file's permissions away stops this process from reading it. It does not for
 * root, which reads a file of mode 000 like any other (most containers and CI images run tests as
 * root). A test that makes a path unreadable with chmod has nothing to observe there, so it is
 * written `it.skipIf(!permissionsDenyReads)` and shows as skipped rather than as a failure.
 */
function probe() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'codedeck-permission-probe-'));
  const file = path.join(directory, 'probe');
  try {
    writeFileSync(file, 'probe');
    chmodSync(file, 0o000);
    try {
      readFileSync(file);
      return false;
    } catch (error) {
      if (error.code === 'EACCES') return true;
      throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export const permissionsDenyReads = probe();
