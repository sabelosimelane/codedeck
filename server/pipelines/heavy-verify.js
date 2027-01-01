import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

// Shared by the controllers of one OS user, so that two of them never verify on one host at once.
export const sharedVerifyLockDir = () => path.join(tmpdir(), 'codedeck-verify-' + process.getuid());

// One writer transaction on an otherwise empty, dedicated database. A crashed
// controller loses its OS lock immediately. No stale-file or PID recovery race.
export function tryHeavyVerify(host, directory) {
  if (typeof host !== 'string' || !host.trim()) throw new TypeError('Expected a verification host');
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new TypeError('Expected an absolute verification lock directory');
  mkdirSync(directory, {recursive:true, mode:0o700});
  const folder = lstatSync(directory);
  if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o022))
    throw new Error('Unsafe verification lock directory');
  const name = createHash('sha256').update(host).digest('hex');
  const db = new Database(path.join(directory, name + '.sqlite'), {timeout:0});
  try {
    db.exec('BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (error.code === 'SQLITE_BUSY') return null;
    throw error;
  }
}
