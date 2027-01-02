#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { cleanupLaunch } from '../src/portable-cleanup.js';
import { closeSync, existsSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { activityPage } from '../src/activity-page.js';
import { openDatabase } from '../src/board/db.js';
import { cleanRun, forgetKept, pruneRuns, runsOf } from '../src/clean.js';
import { openCrew } from '../src/crew.js';
import { checkProject } from './checks.mjs';
import { inflateRawSync } from 'node:zlib';
import { createCrewDriver } from '../src/driver.js';
import { clearLimit, limitLines } from '../src/limits.js';
import { quality } from '../src/quality.js';
import { effortPage } from '../src/effort.js';
import { performancePage } from '../src/performance.js';
import { offeredModels } from '../src/models.js';
import { validateProfiles, writeExample } from '../src/profiles.js';
import { askBoard, statsLines, statsOf } from '../src/report.js';
import { EXIT, runBrief } from '../src/run.js';
import { settingsReply } from '../src/settings.js';
import { createServices } from '../src/services/stack.js';
import { exportLines } from '../src/services/templates.js';
import { recoveryAnswer } from '../src/recovery-answer.js';
import { recoveryPage } from '../src/recovery-page.js';
import { reusePage } from '../src/reuse-page.js';
import { staffingPage } from '../src/staffing-page.js';
import { startersPage } from '../src/starters-page.js';
import { checkNativeModule } from '../src/start-check.js';
import { requirePane } from '../src/terminal/pane-wire.js';
import { runTerminal } from '../src/terminal/program.js';

const version = import.meta.portable ? import.meta.crewVersion : JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const crewHome = () => path.join(homedir(), '.codedeck-crew');
const print = line => process.stdout.write(`${line}\n`);

/** `--worktree <path>` and, for `env`, `--json`. */
function options(args, allowed) {
  const found = { worktree: process.cwd(), json: false };
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (!allowed.includes(name)) throw new Error(`unknown option ${JSON.stringify(name)}`);
    if (name === '--json') found.json = true;
    else {
      index += 1;
      if (!args[index]) throw new Error('--worktree needs a path');
      found.worktree = path.resolve(args[index]);
    }
  }
  return found;
}

const describePorts = ports => Object.entries(ports).map(([name, port]) => `  ${name}=${port}`);

async function servicesCommand(services, verb, args) {
  if (!['up', 'env', 'status', 'down'].includes(verb)) throw new Error('services takes up, env, status or down');
  const { worktree, json } = options(args, verb === 'env' ? ['--worktree', '--json'] : ['--worktree']);
  if (verb === 'up') {
    const { composeProject, ports } = await services.up(worktree);
    print([`${composeProject}: up`, ...describePorts(ports)].join('\n'));
  } else if (verb === 'env') {
    const env = await services.env(worktree);
    process.stdout.write(json ? `${JSON.stringify(env)}\n` : exportLines(env));
  } else if (verb === 'status') {
    const found = await services.status(worktree);
    print([
      `${found.composeProject}: ${found.status}`,
      ...describePorts(found.ports),
      ...found.services.map(one => `  ${one.service}: ${one.state}${one.health ? `, ${one.health}` : ''}${one.published.length ? `, port ${one.published.join(', ')}` : ''}`),
    ].join('\n'));
  } else {
    const { composeProject } = await services.down(worktree);
    print(`${composeProject}: down`);
  }
}

/** The options of the commands that are asked about a run from another terminal. */
function runOptions(args, flags, values) {
  const found = {};
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (flags.includes(name)) found[name.slice(2)] = true;
    else if (values.includes(name)) {
      index += 1;
      if (!args[index]) throw new Error(`${name} needs a value`);
      found[name.slice(2)] = args[index];
    } else throw new Error(`unknown option ${JSON.stringify(name)}`);
  }
  const given = path.resolve(found.worktree ?? process.cwd());
  // A worktree that is gone can still be named, to clean after it.
  found.worktree = existsSync(given) ? realpathSync(given) : given;
  return found;
}

async function withDatabase(work) {
  const home = crewHome();
  const file = path.join(home, 'crew.db');
  if (!existsSync(file)) throw new Error('no crew has run on this machine yet');
  const db = openDatabase(file);
  try {
    return await work(db, home);
  } finally {
    db.close();
  }
}

const describeCleaned = done => [
  ...done.removed.map(folder => `removed ${folder}`),
  ...done.kept.map(ref => `kept work that was not merged at ${ref}`),
  ...done.remaining.map(one => `${one.folder} stays: ${one.reason}`),
];

async function confirmForgetting(refs) {
  const list = refs.join('\n');
  if (!process.stdin.isTTY) throw new Error(`deleting kept work is agreed to at a terminal. Kept:\n${list}`);
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await lines.question(`${list}\nDelete this work for good? [y/N] `)).trim().toLowerCase() === 'y';
  } finally {
    lines.close();
  }
}

const cleanCommand = args => withDatabase(async (db, home) => {
  const { worktree, run, 'forget-kept': forget } = runOptions(args, ['--forget-kept'], ['--worktree', '--run']);
  const runIds = runsOf(db, { worktree, runId: run });
  if (forget) {
    const gone = await forgetKept({ db, runIds, confirm: confirmForgetting });
    print(gone.length === 0 ? 'nothing was deleted' : gone.map(ref => `deleted ${ref}`).join('\n'));
    return;
  }
  const services = createServices({ home });
  const lines = [];
  let remaining = 0;
  for (const runId of runIds) {
    const done = await cleanRun({ db, home, runId, services });
    remaining += done.remaining.length;
    lines.push(...describeCleaned(done));
  }
  print(lines.length === 0 ? 'nothing to remove' : lines.join('\n'));
  if (remaining > 0) process.exitCode = EXIT.failed;
});

/**
 * Cleans a run up in a process of its own, which outlives this one. Whoever closes the terminal ends
 * what ran in it, soon and by force: CodeDeck after two seconds, and removing worktrees takes longer.
 */
async function cleanApart(runId) {
  const home = crewHome();
  const log = openSync(path.join(home, 'runs', runId, 'clean.log'), 'a', 0o600);
  try {
    // Not in the run worktree, which may be removed meanwhile.
    const { args, input } = import.meta.portable
      ? cleanupLaunch(globalThis.__launch, globalThis.__encoded)
      : { args: [fileURLToPath(import.meta.url)], input: null };
    const child = spawn(process.execPath, [...args, 'clean', '--run', runId], {
      cwd: home, detached: true, stdio: [input === null ? 'ignore' : 'pipe', log, log],
    });
    await once(child, 'spawn');
    if (input !== null) {
      const sent = finished(child.stdin);
      child.stdin.end(input);
      await sent;
    }
    child.unref();
  } finally {
    closeSync(log);
  }
}

const statsCommand = args => withDatabase(async db => {
  const { worktree, run, json } = runOptions(args, ['--json'], ['--worktree', '--run']);
  const runId = runsOf(db, { worktree, runId: run }).at(-1);
  if (!runId) throw new Error(`no crew has run in ${worktree}`);
  const stats = statsOf(db, runId);
  print(json ? JSON.stringify(stats) : statsLines(stats).join('\n'));
});

const limitsCommand = args => withDatabase(db => {
  if (args.length > 0 && (args[0] !== '--clear' || args.length !== 2)) throw new Error('limits takes nothing, or --clear <provider>');
  print((args.length > 0 ? clearLimit(db, args[1]) : limitLines(db)).join('\n'));
});

async function pruneCommand(services) {
  const home = crewHome();
  const lines = [];
  if (existsSync(path.join(home, 'crew.db'))) {
    await withDatabase(async db => {
      for (const done of await pruneRuns({ db, home, services })) lines.push(...describeCleaned(done));
    });
  }
  const { removed } = await services.prune();
  lines.push(...removed.map(name => `removed ${name}`));
  print(lines.length === 0 ? 'nothing to remove' : lines.join('\n'));
}

/**
 * `run --profile <name>`: the terminal program an agent saved in CodeDeck launches (Spec §10).
 * With `--brief <file>` it is one round for a person at the terminal (§10.1).
 */
async function runCommand(args) {
  const found = runOptions(args, ['--auto-checks'], ['--brief', '--profile', '--profile-data', '--policy', '--intent']);
  const autoChecks = found['auto-checks'] === true;
  if (!found.profile) throw new Error('run needs --profile <name>');
  // A workflow can pin one validated profile for this run without changing saved settings.
  let suppliedProfile;
  const data = found['profile-data'];
  if (data !== undefined) {
    try {
      if (!autoChecks || !/^[a-zA-Z0-9_-]{1,2048}$/.test(data)) throw new Error();
      const bytes = Buffer.from(data, 'base64url');
      if (bytes.toString('base64url') !== data) throw new Error();
      const profile = JSON.parse(inflateRawSync(bytes, { maxOutputLength: 65536 }).toString('utf8'));
      suppliedProfile = validateProfiles({ version: 1, profiles: { [found.profile]: profile } })[found.profile];
    } catch {
      throw new Error('Invalid workflow profile. Check the selected profile in Settings.');
    }
  }
  let adaptive = null;
  if (found.policy !== undefined || found.intent !== undefined) {
    if (!['adaptive-v1', 'adaptive-v2'].includes(found.policy)) throw new Error('Adaptive development needs --policy adaptive-v1 or adaptive-v2');
    if (found.intent !== 'deliver' && found.intent !== 'diagnose') throw new Error('Adaptive development needs --intent deliver or --intent diagnose');
    if (!autoChecks) throw new Error('Adaptive development needs --auto-checks');
    adaptive = { intent: found.intent, ...(found.policy === 'adaptive-v2' && { autoEval: true, barrier: true }) };
  }
  if (!found.brief) return terminalCommand(found.profile, autoChecks, adaptive, suppliedProfile);
  let brief;
  try {
    brief = readFileSync(path.resolve(found.brief), 'utf8');
  } catch (error) {
    throw new Error(`cannot read the brief ${found.brief}: ${error.code}`);
  }
  if (brief.trim() === '') throw new Error(`the brief ${found.brief} is empty`);

  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => stop.abort());
  const { code } = await runBrief({ worktree: process.cwd(), home: crewHome(), profileName: found.profile, suppliedProfile, autoChecks, adaptive, brief, print, signal: stop.signal });
  process.exitCode = code;
}

async function terminalCommand(profileName, autoChecks, adaptive, suppliedProfile) {
  // Before anything is read or made: without a terminal there is nobody to run for.
  if (!process.stdin.isTTY) throw new Error('the crew needs a terminal for its input; without one, give it a brief with `run --brief <file>`');
  if (autoChecks) requirePane(process.env.TMUX_PANE);
  let session = null;
  let driver = null;
  // A terminal that closed takes its output with it; the crew still has to clear up.
  process.stdout.on('error', error => { if (!['EIO', 'EPIPE'].includes(error.code)) throw error; });
  const crew = await openCrew({
    worktree: process.cwd(), home: crewHome(), profileName, suppliedProfile, autoChecks, adaptive,
    print: line => (session ? String(line).split('\n').forEach(one => session.event(one)) : print(line)),
    onCounts: counts => session?.counts(counts),
  });
  try {
    const terminal = runTerminal({
      input: process.stdin,
      output: process.stdout,
      version,
      createDriver: given => {
        session = given;
        // What goes wrong is shown above the status line, not written across it.
        driver = createCrewDriver(crew, given, { onError: error => given.event(`The crew stopped: ${error?.message || error}`) });
        return driver;
      },
    });
    // Not `once`: a second signal would end the process in the middle of clearing up.
    for (const name of ['SIGHUP', 'SIGTERM']) process.on(name, terminal.hangUp);
    process.on('SIGINT', () => {
      // Ctrl-C is read from the terminal. One pressed while clearing up must not cut it short.
    });
    await terminal;
  } finally {
    driver?.stop();
    await driver?.settled();
    session = null;
    try {
      await crew.leave({ handOver: cleanApart });
    } finally {
      await crew.close();
    }
  }
}

/** `settings` prints them; `settings --save` takes them on standard input. Always one line of JSON. */
async function settingsCommand(args) {
  const save = args[0] === '--save';
  const unknown = args[save ? 1 : 0];
  if (unknown !== undefined) throw new Error(`unknown option ${JSON.stringify(unknown)}`);
  let input = null;
  if (save) {
    input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  }
  const { ok, reply } = settingsReply(crewHome(), input);
  print(JSON.stringify(reply));
  if (!ok) process.exitCode = EXIT.failed;
}

async function main(args) {
  if (!import.meta.portable && args[0] === 'portable') {
    if (args.length !== 1) throw new Error('portable takes no options');
    const { portableProgram } = await import('./portable.mjs');
    process.stdout.write(await portableProgram());
    return;
  }
  if (args.length === 1 && args[0] === '--version') {
    print(`codedeck-crew ${version}`);
    return;
  }
  if (args[0] === 'checks') {
    const { worktree, intent, base } = runOptions(args.slice(1), [], ['--worktree', '--intent', '--base']);
    const result = checkProject(worktree, intent, base);
    print(JSON.stringify(result));
    if (result.refused) process.exitCode = EXIT.failed;
    return;
  }
  if (args[0] === 'settings') {
    checkNativeModule();
    return settingsCommand(args.slice(1));
  }
  if (args[0] === 'models') {
    if (args.length > 1) throw new Error('models takes no options');
    print(JSON.stringify(await offeredModels()));
    return;
  }
  checkNativeModule();
  if (args[0] === 'run') return runCommand(args.slice(1));
  if (!import.meta.portable && args[0] === 'init-profile') {
    if (args.length > 1) throw new Error('init-profile takes no options');
    const file = writeExample(crewHome());
    print(`Wrote ${file}. The launch line of the agent to save in CodeDeck, with /clear as its reset command:`);
    print(`  node ${fileURLToPath(import.meta.url)} run --profile standard`);
    return;
  }
  if (args[0] === 'clean') return cleanCommand(args.slice(1));
  if (['performance', 'effort', 'quality', 'activity', 'staffing', 'reuse', 'recovery', 'starters'].includes(args[0])) {
    if (args.length !== 2) throw new Error(`${args[0]} takes one query`);
    let query;
    try {
      query = JSON.parse(args[1]);
    } catch {
      throw new Error(`${args[0]} query must be JSON`);
    }
    const page = {
      performance: performancePage, effort: effortPage, quality, activity: activityPage, staffing: staffingPage, reuse: reusePage, recovery: recoveryPage,
      starters: startersPage,
    }[args[0]];
    const reply = page(crewHome(), query);
    print(JSON.stringify(reply));
    if (reply.refused) process.exitCode = EXIT.failed;
    return;
  }
  if (args[0] === 'recovery-answer') {
    if (args.length !== 2) throw new Error('recovery-answer takes one answer');
    let input;
    try {
      input = JSON.parse(args[1]);
    } catch {
      throw new Error('recovery-answer must be JSON');
    }
    print(JSON.stringify(await recoveryAnswer(crewHome(), input)));
    return;
  }
  if (args[0] === 'limits') return limitsCommand(args.slice(1));
  if (args[0] === 'stats') return statsCommand(args.slice(1));
  if (args[0] === 'board') {
    const { worktree } = runOptions(args.slice(1), [], ['--worktree']);
    print((await askBoard(crewHome(), worktree)).join('\n'));
    return;
  }
  if (args[0] === 'services' || args[0] === 'prune') {
    const services = createServices({ home: crewHome() });
    if (args[0] === 'services') return servicesCommand(services, args[1], args.slice(2));
    options(args.slice(1), []);
    return pruneCommand(services);
  }
  throw new Error(`unknown command ${JSON.stringify(args[0] ?? '')}. Available: --version, init-profile, settings, models, run, board, stats, performance, effort, quality, activity, staffing, reuse, recovery, starters, recovery-answer, limits, clean, services, prune`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`codedeck-crew: ${error?.message || error}\n`);
  process.exitCode = EXIT.failed;
}
