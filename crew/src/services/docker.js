/** The `docker` command. What it prints may hold secrets, so it is returned and never logged. */
import { execFile } from 'node:child_process';

export function runDocker(args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') resolve({ code: null, stdout: '', stderr: '', missing: true });
      else if (error && typeof error.code !== 'number') reject(new Error(`docker ${args[0]} did not finish: ${error.signal ?? error.code}`));
      else resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}
