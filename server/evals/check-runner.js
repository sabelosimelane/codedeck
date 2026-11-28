/**
 * Runs a case's checks one at a time (Spec §8.3, §8.4 scoring). Each check runs with
 * `sh -c` in the eval repository, with its own timeout; a check with `patch: true`
 * has its patch applied before the command and reversed after. Only the last 4 KiB
 * of output are kept.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';

export const CHECK_TAIL_BYTES_MAX = 4096;

function tailOf(output) {
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(String(output ?? ''), 'utf8');
  return buffer.subarray(Math.max(0, buffer.length - CHECK_TAIL_BYTES_MAX)).toString('utf8');
}

function runCommand(repoPath, command, timeoutMs, signal) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile('sh', ['-c', command], { cwd: repoPath, timeout: timeoutMs, signal, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`;
      const killed = error !== null && (error.killed === true || typeof error.signal === 'string');
      if (killed) {
        resolve({ observed: 'fail', exitCode: null, timedOut: true, tail: tailOf(output), ms: Date.now() - started });
      } else {
        resolve({ observed: error ? 'fail' : 'pass', exitCode: typeof error?.code === 'number' ? error.code : 0, timedOut: false, tail: tailOf(output), ms: Date.now() - started });
      }
    });
  });
}

function applyPatch(repoPath, patchPath, reverse) {
  return new Promise((resolve) => {
    const args = reverse ? ['apply', '-R', patchPath] : ['apply', patchPath];
    execFile('git', ['-C', repoPath, ...args], (error) => resolve(!error));
  });
}

/**
 * Runs `checks` in order. Returns one result per check:
 * `{ checkId, expected, observed, exitCode, ms, timedOut, tail, scoringFailed }`.
 * A patch that does not apply is the outcome `fail` for an `expect: fail` check and
 * `scoring_failed` for an `expect: pass` check.
 */
export async function runChecks({ repoPath, checks, patchesDir, abortSignal }) {
  const results = [];
  for (const check of checks) {
    if (abortSignal?.aborted) break;
    const started = Date.now();
    let applied = false;
    if (check.patch) {
      applied = await applyPatch(repoPath, path.join(patchesDir, `${check.id}.patch`), false);
      if (!applied) {
        results.push({
          checkId: check.id,
          expected: check.expect,
          observed: 'fail',
          exitCode: null,
          ms: Date.now() - started,
          timedOut: false,
          tail: '',
          scoringFailed: check.expect === 'pass',
        });
        continue;
      }
    }
    const outcome = await runCommand(repoPath, check.command, check.timeoutSec * 1000, abortSignal);
    if (applied) await applyPatch(repoPath, path.join(patchesDir, `${check.id}.patch`), true);
    results.push({
      checkId: check.id,
      expected: check.expect,
      observed: outcome.observed,
      exitCode: outcome.exitCode,
      ms: outcome.ms,
      timedOut: outcome.timedOut,
      tail: outcome.tail,
      scoringFailed: false,
    });
  }
  return results;
}
