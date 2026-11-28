/** Git for role evals: every failure is a 422 naming what Git refused, never file contents. */
import { execFile } from 'node:child_process';

export class EvalGitError extends Error {
  constructor(message) {
    super(message);
    this.status = 422;
  }
}

function describeFailure(error, args) {
  const detail = String(error?.stderr ?? error?.message ?? error).split('\n').map((line) => line.trim()).filter(Boolean)[0];
  return detail ? `${detail}` : `git ${args.join(' ')} failed`;
}

export function runGitBuffer(args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const refusal = new EvalGitError(describeFailure(error, args));
        refusal.cause = error;
        if (stderr) refusal.stderr = String(stderr);
        reject(refusal);
        return;
      }
      resolve(stdout);
    });
  });
}

export async function runGit(args, { cwd } = {}) {
  const output = await runGitBuffer(args, { cwd });
  return output.toString('utf8').trim();
}
