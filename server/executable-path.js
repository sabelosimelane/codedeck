/**
 * Finds the program a bare name stands for, before it is started.
 *
 * On macOS, Node looks for a bare name by trying to start a process in each PATH folder in turn. Every folder
 * without the program costs a process that ends at once, and the terminal status starts tmux dozens of
 * times every few seconds. The lookup is repeated per launch, so a changed PATH or an upgrade is followed.
 */
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

function isProgram(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    // Not in this folder, or not ours to run: the next one may hold it.
    return false;
  }
}

/** The full path of `name` per `env.PATH`. A path, or a name that is not found, is returned as it is, so that starting it reports the system's own error. */
export function executablePath(name, env = process.env) {
  if (typeof name !== 'string' || !name) throw new TypeError('executable path: name must be nonempty text');
  if (name.includes(path.sep)) return name;
  return (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)
    .map(dir => path.join(dir, name)).find(isProgram) ?? name;
}
