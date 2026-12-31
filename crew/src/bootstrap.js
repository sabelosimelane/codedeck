/** A single setup turn, before the first snapshot, for a task that starts with documentation alone. */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adapterOf } from './adapters/index.js';
import { digestOf } from './board/units.js';
import { runCommand, runCommands } from './command.js';
import { discoverChecks } from './discover-checks.js';
import { gitOutput } from './git.js';
import { demand, isObject } from './guard.js';
import { createProcessLog } from './processes.js';
import { snapshotTree, withTemporaryIndex } from './snapshot.js';
import { runTurn } from './turns.js';

const instructions = `First setup only. This linked task has plans but no runnable checks. Read the request and its project instructions below.
Create only the smallest working scaffold for the first requested work, in the project's specified stack. Write one meaningful failing test first, implement the minimal behavior and see it pass. Leave a runnable root test command (npm test, Makefile test, Maven or Gradle wrapper, or locked uv with pytest). Ignore generated dependencies and build output.
Do not commit, stage files, edit documentation or .codedeck, mark work complete, start services, contact external systems, use credentials or implement later work. The board has not started. The regular developers will get the entire request.
Write a small JSON file at the path in the CREW_BOOTSTRAP_PROOF environment variable. It must describe a change to ONE test assertion that makes the test fail, using exactly these fields:
{"file":"relative/path/to/the.test.js","from":"the unique passing assertion text","to":"the same assertion with a deliberately wrong expected value"}
Leave the test passing. We will replay the change in a disposable copy. No dummy tests or commands that always pass.

Request for context only:
`;

/** Only a new, ordinary test file inside the disposable copy may be changed for the negative control. */
function failingTest(root, proof) {
  const stat = lstatSync(proof, { throwIfNoEntry: false });
  demand(stat?.isFile() && stat.size <= 16_384, 'Bootstrap needs a red proof file of at most 16 KiB.');
  let data;
  try { data = JSON.parse(readFileSync(proof, 'utf8')); }
  catch { throw new Error('Bootstrap red proof must be JSON.'); }
  demand(isObject(data) && Object.keys(data).length === 3, 'Bootstrap red proof requires file, from and to.');
  const { file, from, to } = data;
  demand(typeof file === 'string' && file.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part))
    && /test|spec/i.test(file) && !file.startsWith('docs/'), 'Bootstrap red proof must name a relative test file.');
  demand([from, to].every(part => typeof part === 'string' && part.trim() && !part.includes('\0')) && from !== to,
    'Bootstrap red proof requires different nonempty from and to strings.');
  const target = path.join(root, file);
  demand(lstatSync(target, { throwIfNoEntry: false })?.isFile() && realpathSync(target) === target,
    'Bootstrap red proof needs a regular test file in the snapshot.');
  const green = readFileSync(target, 'utf8');
  demand(green.includes(from) && green.indexOf(from) === green.lastIndexOf(from), 'Bootstrap red proof must identify one unique assertion.');
  return { target, green, red: green.replace(from, () => to) };
}

/** Replay on just what a member will see, without exposing the task to a failing edit or generated dependencies. */
async function verify(root, tree, proof, options) {
  const { cwd, signal } = options;
  await withTemporaryIndex(root, async env => {
    await gitOutput(root, ['read-tree', tree], { env });
    await gitOutput(root, ['checkout-index', '--all', '--prefix=' + cwd + path.sep], { env });
  });
  const { setup, checks } = discoverChecks(cwd);
  const { target, red, green } = failingTest(cwd, proof);
  await runCommands(setup, 'Bootstrap setup', options);
  demand(realpathSync(target) === target && readFileSync(target, 'utf8') === green, 'Bootstrap setup changed the test.');
  writeFileSync(target, red);
  let failed = false;
  for (const command of checks.piece) {
    const result = await runCommand(command, options);
    demand(!signal.aborted && result.code !== null, 'Bootstrap red proof was interrupted.');
    if (result.code !== 0) { failed = true; break; }
  }
  demand(failed, 'Bootstrap red proof failed: all checks passed with the deliberately incorrect assertion.');
  demand(realpathSync(target) === target, 'Bootstrap changed the test path.');
  writeFileSync(target, green);
  await runCommands([...new Set([...checks.piece, ...checks.final])], 'Bootstrap verification', options);
}

const attemptFolder = (root, home, link) => path.join(home, 'bootstrap', digestOf(root + '\0' + link.workflowRunId));

/** A failed or interrupted first setup may already have written a discoverable test command. */
export function checkPreviousSetup(root, home, link) {
  const folder = attemptFolder(root, home, link);
  const attempt = lstatSync(folder, { throwIfNoEntry: false });
  demand(!attempt || (attempt.isDirectory() && lstatSync(path.join(folder, 'verified'), { throwIfNoEntry: false })?.isDirectory()),
    'First setup was not verified for this workflow. Review the task files before starting a new workflow.');
}

export async function bootstrap({ root, home, profile, brief, link, env, signal, agentPluginsOff, print }) {
  const folder = attemptFolder(root, home, link);
  const processes = createProcessLog(path.join(folder, 'processes'));
  const proof = path.join(folder, 'red.json');
  const head = await gitOutput(root, ['rev-parse', 'HEAD']);
  const before = await snapshotTree(root);
  mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
  demand(!lstatSync(folder, { throwIfNoEntry: false }), 'First setup already attempted for this workflow. Check the task files before continuing.');
  mkdirSync(folder, { mode: 0o700 });
  const member = profile.members[0];
  const timeoutMs = Math.min(profile.limits.turnMinutes, profile.limits.minutes) * 60_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  print(`First setup: ${member.name} (${member.provider}, ${member.model}) prepares a tested scaffold before development.`);
  try {
    const result = await runTurn({
      adapter: adapterOf(member.provider), model: member.model, effort: member.effort, conversationId: null,
      cwd: root, env: { ...env, CREW_BOOTSTRAP_PROOF: proof }, agentPluginsOff, timeoutMs, signal: stop,
      prompt: instructions + brief, processes, logFile: path.join(folder, 'm1', 'turn.log'),
      visible: env.TMUX_PANE !== undefined, role: 'builder', notice: print,
    });
    demand(result.outcome === 'ok', `First setup ended with ${result.outcome}. Check the task files before continuing.`);
    demand(await gitOutput(root, ['rev-parse', 'HEAD']) === head, 'First setup changed HEAD. Review the task before continuing.');
    const tree = await snapshotTree(root);
    const changed = await gitOutput(root, ['diff-tree', '-r', '-z', '--name-only', '--diff-filter=DMRT', before, tree]);
    demand(changed.split('\0').every(name => !name || name === '.gitignore'), 'First setup changed existing docs or task files. Review the task before continuing.');
    const cwd = realpathSync(mkdtempSync(path.join(folder, 'check-')));
    try {
      await verify(root, tree, proof, { cwd, env, signal: stop, processes });
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
    demand(!stop.aborted && await snapshotTree(root) === tree, 'First setup was interrupted or the task changed during verification.');
  } finally {
    await processes.endLeftovers();
  }
  mkdirSync(path.join(folder, 'verified'), { mode: 0o700 });
  print('First setup passed the red and green checks. Starting ordinary development.');
}
