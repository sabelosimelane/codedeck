/** Git, run without a shell. */
import { execFile } from 'node:child_process';
import { absolute, demand } from './guard.js';

/** `env` adds to this process's environment; `input` is written to Git's standard input. */
export function gitOutput(cwd, args, { env, input } = {}) {
  absolute(cwd, 'git: folder');
  demand(Array.isArray(args) && args.every(arg => typeof arg === 'string' && !arg.includes('\0')), 'git: arguments must be text');
  return new Promise((resolve, reject) => {
    const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(env && { env: { ...process.env, ...env } }) };
    const child = execFile('git', ['-C', cwd, ...args], options, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else reject(Object.assign(new Error(`git ${args[0]} failed in ${cwd}: ${String(stderr || error.message).trim()}`), { code: error.code }));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}
