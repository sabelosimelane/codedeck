/** One copy of a project's services for one worktree: up, its environment, status, down (Spec §6). */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { lastLines, runCommands } from '../command.js';
import { loadProjectConfig } from '../config.js';
import { ProblemsError } from '../errors.js';
import { gitOutput } from '../git.js';
import { absolute, demand, integer, isObject, text } from '../guard.js';
import { composeProblems, composeVersionProblem, includedServices, memoryProblem, publishedPorts } from './checks.js';
import { runDocker } from './docker.js';
import { findFixedPorts } from './fixed-ports.js';
import { COMPOSE_PROJECT, isPortFree, releasePorts, reservationOwners, reservePorts } from './ports.js';
import { createRecords } from './records.js';
import { overrideFile, renderEnv, templateReferences } from './templates.js';

async function worktreeRoot(folder) {
  text(folder, 'the worktree');
  return (await gitOutput(path.resolve(folder), ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
}

/** A worktree used on its own is named after its path. */
const identityOf = root => ({ run: createHash('sha256').update(root).digest('hex').slice(0, 8), member: 'wt' });

function nameOf({ run, member }) {
  const name = `cdcrew-${run}-${member}`;
  demand(COMPOSE_PROJECT.test(name), 'identity: run must be 8 hex digits and member letters and digits');
  return name;
}

const failed = (what, result) => new Error(`${what} failed with exit code ${result.code}\n${lastLines(result.stderr, 40).join('\n')}`);

/** The ports each service would have, to fill the templates in before anything is started. */
const placeholders = services => Object.fromEntries(Object.entries(services)
  .map(([name, ports]) => [name, Object.fromEntries(ports.map(port => [port.target, 1]))]));

export function createServices({ home, docker = runDocker, isFree = isPortFree } = {}) {
  absolute(home, 'createServices: home');
  demand(typeof docker === 'function' && typeof isFree === 'function', 'createServices needs docker and isFree');
  const records = createRecords(path.join(home, 'stacks'));
  const portFolder = path.join(home, 'ports');
  const overrideOf = name => path.join(home, 'stacks', `${name}.override.yml`);

  const call = async (args, options) => {
    const result = await docker(args, options);
    demand(isObject(result), 'docker gave no result');
    if (!result.missing) demand(Number.isInteger(result.code), `docker ${args[0]} gave no exit code`);
    return result;
  };
  const demandDocker = async (what, args, options) => {
    const result = await call(args, options);
    if (result.missing) throw new Error(`${what} failed: Docker is not installed`);
    if (result.code !== 0) throw failed(what, result);
    return text(result.stdout || '\n', `${what}: output`);
  };

  const compose = (record, args) => ['compose', '-p', record.composeProject, '-f', record.composeFile, '-f', overrideOf(record.composeProject), ...args];
  const environment = (root, ports) => ({
    ...process.env,
    ...Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, String(port)])),
    PWD: root,
  });

  async function dockerProblems(problems) {
    const version = await call(['compose', 'version', '--short']);
    if (version.missing) { problems.push('Docker is not installed, and services need it'); return null; }
    if (version.code !== 0) { problems.push(`Docker Compose is not available: ${lastLines(version.stderr, 3).join(' ')}`); return null; }
    const old = composeVersionProblem(version.stdout.trim());
    if (old) problems.push(old);
    const info = await call(['info', '--format', '{{.MemTotal}}']);
    if (info.code !== 0) { problems.push(`Docker is not running: ${lastLines(info.stderr, 3).join(' ')}`); return null; }
    return { bytes: integer(Number(info.stdout.trim()), 'the memory Docker reports', 1, Number.MAX_SAFE_INTEGER) };
  }

  /** Everything of Spec §6.3, found before anything is started. Every finding is listed together. */
  async function preflight(folder, { active = 1, identity, config: given } = {}) {
    integer(active, 'active', 1, 8);
    const root = await worktreeRoot(folder);
    const composeProject = nameOf(identity ?? identityOf(root));
    // A crew gives the copy of crew.json its round started with; `services` on its own reads the file.
    const config = given ?? loadProjectConfig(root);
    const problems = [];
    let composeFile = null;
    let services = null;
    const refuse = () => { if (problems.length > 0) throw new ProblemsError(`the services of ${root} cannot be copied safely`, problems); };

    if (config.services) {
      const { compose: relative, include, memoryMb } = config.services;
      composeFile = path.join(root, relative);
      const tracked = (await gitOutput(root, ['ls-files', '-z', '--', `:(literal)${relative}`])) !== '';
      if (!tracked || !existsSync(composeFile)) problems.push(`services.compose: ${relative} is not tracked by Git in this worktree`);
      else if (path.relative(root, realpathSync(composeFile)).startsWith('..')) problems.push(`services.compose: ${relative} leads outside the worktree`);
      const memory = await dockerProblems(problems);
      if (memory && problems.every(problem => !problem.startsWith('services.compose'))) {
        const result = await call(['compose', '-p', composeProject, '-f', composeFile, 'config', '--format', 'json', '--no-path-resolution'],
          { cwd: root, env: environment(root, {}) });
        if (result.code !== 0) problems.push(`Docker cannot read ${relative}: ${lastLines(result.stderr, 5).join(' ')}`);
        else {
          let parsed;
          try {
            parsed = JSON.parse(result.stdout);
          } catch {
            // The parser's message quotes the output, which may hold secrets.
            throw new Error(`the configuration Docker printed for ${relative} is not JSON`);
          }
          problems.push(...composeProblems({ parsed, include, probe: composeProject, composeDirectory: path.dirname(composeFile), worktree: root }));
          const published = publishedPorts(parsed, includedServices(parsed, include));
          services = published.services;
          const tooMuch = memoryProblem({ active, memoryMb, dockerBytes: memory.bytes });
          if (tooMuch) problems.push(tooMuch);
          for (const hit of await findFixedPorts({ root, composeFile: relative, hostPorts: published.hostPorts, knownPortUses: config.knownPortUses })) {
            problems.push(`${hit.file}:${hit.line} holds the port ${hit.port}, which ${relative} publishes: read it from the settings, or list the file in knownPortUses with a reason`);
          }
        }
      }
    }
    if (!config.services || services) {
      try {
        renderEnv(config.env, { services: placeholders(services ?? {}), ports: Object.fromEntries(config.ports.map(name => [name, 1])) });
      } catch (error) {
        if (!(error instanceof ProblemsError)) throw error;
        problems.push(...error.problems);
      }
    }
    refuse();
    return { root, composeProject, config, composeFile, services };
  }

  /** The port Docker chose can change when a container restarts, so it is read every time. */
  async function readPorts(record, config) {
    const found = {};
    for (const template of Object.values(config.env)) {
      for (const { kind, service, port } of templateReferences(template).references) {
        if (kind !== 'service') continue;
        const published = record.services?.[service]?.find(entry => entry.target === port);
        if (!published || found[service]?.[port]) continue; // an unknown one is reported by renderEnv
        const result = await call(compose(record, ['port', '--protocol', published.protocol, service, String(port)]),
          { cwd: record.worktree, env: environment(record.worktree, record.ports) });
        const match = result.code === 0 && /^127\.0\.0\.1:(\d{1,5})\s*$/.exec(result.stdout);
        if (!match) {
          throw new Error(`Docker gives no port for port ${port} of the service "${service}". Run \`codedeck-crew services up\` again. ${lastLines(result.stderr, 3).join(' ')}`);
        }
        (found[service] ??= {})[port] = integer(Number(match[1]), `the port Docker gave for "${service}"`, 1, 65535);
      }
    }
    return found;
  }

  const recorded = (root, identity) => {
    const record = records.read(nameOf(identity ?? identityOf(root)));
    if (!record) throw new Error(`no services were started for ${root}: run \`codedeck-crew services up\``);
    return record;
  };

  async function env(folder, { identity, config: given } = {}) {
    const root = await worktreeRoot(folder);
    const record = recorded(root, identity);
    const config = given ?? loadProjectConfig(root);
    const unstarted = config.ports.filter(name => record.ports[name] === undefined);
    if (unstarted.length > 0) throw new Error(`no port was chosen for ${unstarted.join(', ')}: run \`codedeck-crew services up\` again`);
    const ports = Object.fromEntries(config.ports.map(name => [name, record.ports[name]]));
    return renderEnv(config.env, { services: await readPorts(record, config), ports });
  }

  async function start(folder, options = {}) {
    const { root, composeProject, config, composeFile, services } = await preflight(folder, options);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    const before = records.read(composeProject);
    const record = { composeProject, worktree: root, status: 'starting', ports: {}, composeFile, services };
    for (const name of config.ports) if (before?.ports[name] !== undefined) record.ports[name] = before.ports[name];
    // Recorded before anything exists, so that `prune` never takes a copy being started for a lost one.
    records.write(record);
    releasePorts(portFolder, composeProject, Object.values(record.ports));
    const missing = config.ports.filter(name => record.ports[name] === undefined);
    const chosen = await reservePorts(portFolder, composeProject, missing.length, { isFree });
    missing.forEach((name, index) => { record.ports[name] = chosen[index]; });
    records.write(record);
    try {
      if (config.services) {
        writeFileSync(overrideOf(composeProject), overrideFile(services), { mode: 0o600 });
        await demandDocker('docker compose up', compose(record, ['up', '-d', '--wait', '--wait-timeout', '120', ...config.services.include]),
          { cwd: root, env: environment(root, record.ports) });
      }
      record.status = 'up';
      records.write(record);
      return { composeProject, ports: record.ports, env: await env(root, options) };
    } catch (error) {
      records.write({ ...record, status: 'failed' });
      throw error;
    }
  }

  /** `services.init`, run once the services are healthy. */
  async function init(folder, options = {}) {
    const root = await worktreeRoot(folder);
    const commands = (options.config ?? loadProjectConfig(root)).services?.init ?? [];
    if (commands.length === 0) return;
    const variables = await env(root, options);
    try {
      await runCommands(commands, 'services.init', { cwd: root, env: { ...process.env, ...variables }, signal: options.signal, processes: options.processes });
    } catch (error) {
      records.write({ ...recorded(root, options.identity), status: 'failed' });
      throw error;
    }
  }

  async function up(folder, options = {}) {
    const started = await start(folder, options);
    await init(folder, options);
    return started;
  }

  async function status(folder, { identity } = {}) {
    const root = await worktreeRoot(folder);
    const composeProject = nameOf(identity ?? identityOf(root));
    const record = records.read(composeProject);
    if (!record) return { composeProject, status: 'down', ports: {}, services: [] };
    const found = [];
    if (record.services) {
      const output = (await demandDocker('docker compose ps', ['compose', '-p', composeProject, 'ps', '-a', '--format', 'json'], { cwd: home })).trim();
      // Compose prints one object a line; releases before 2.21 print a list.
      const rows = output.startsWith('[') ? JSON.parse(output) : output.split('\n').filter(Boolean).map(line => JSON.parse(line));
      for (const row of rows) {
        const published = row.Publishers ?? [];
        demand(Array.isArray(published), 'docker compose ps: Publishers must be a list');
        demand(typeof row.Health === 'string' || row.Health === undefined, 'docker compose ps: Health must be text');
        found.push({
          service: text(row.Service, 'docker compose ps: Service'),
          state: text(row.State, 'docker compose ps: State'),
          health: row.Health || null,
          published: [...new Set(published.map(entry => integer(entry.PublishedPort, 'docker compose ps: PublishedPort', 0, 65535)).filter(Boolean))],
        });
      }
    }
    return { composeProject, status: record.status, ports: record.ports, services: found };
  }

  /** Removes the containers, networks and volumes of one Compose project, and no others. */
  async function downProject(composeProject, record = records.read(composeProject)) {
    demand(COMPOSE_PROJECT.test(composeProject), 'only a Compose project of a crew is removed');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (!record || record.services) {
      await demandDocker('docker compose down', ['compose', '-p', composeProject, 'down', '-v', '--remove-orphans'], { cwd: home });
    }
    releasePorts(portFolder, composeProject);
    rmSync(overrideOf(composeProject), { force: true });
    records.remove(composeProject);
  }

  async function down(folder, { identity } = {}) {
    const composeProject = nameOf(identity ?? identityOf(await worktreeRoot(folder)));
    await downProject(composeProject);
    return { composeProject };
  }

  /** Projects Docker still holds something of: containers in any state, or a volume. */
  async function projectsOfDocker() {
    // Without Docker there is no Compose project. A record of one still refuses to be dropped below.
    if ((await call(['compose', 'version', '--short'])).missing) return [];
    const listed = JSON.parse(await demandDocker('docker compose ls', ['compose', 'ls', '-a', '--format', 'json']));
    demand(Array.isArray(listed), 'docker compose ls must give a list');
    const names = listed.map(entry => text(entry?.Name, 'docker compose ls: Name'));
    const labels = await demandDocker('docker volume ls', ['volume', 'ls', '--filter', 'label=com.docker.compose.project',
      '--format', '{{.Label "com.docker.compose.project"}}']);
    return [...new Set([...names, ...labels.split('\n')])].filter(name => COMPOSE_PROJECT.test(name));
  }

  /** Removes what belongs to no worktree that still exists. */
  async function prune() {
    // Read in this order, a copy started meanwhile has its record before Docker or a port knows it.
    const holders = reservationOwners(portFolder);
    let found = [];
    let failure = null;
    try {
      found = await projectsOfDocker();
    } catch (error) {
      failure = error;
    }
    const all = records.list();
    const live = new Set(all.filter(record => existsSync(path.join(record.worktree, '.git'))).map(record => record.composeProject));
    const removed = [];
    for (const record of all) {
      if (live.has(record.composeProject) || (failure && record.services)) continue;
      await downProject(record.composeProject, record);
      removed.push(record.composeProject);
    }
    for (const name of found) {
      if (live.has(name) || removed.includes(name)) continue;
      await downProject(name, null);
      removed.push(name);
    }
    for (const owner of holders) if (!records.read(owner)) releasePorts(portFolder, owner);
    if (failure) throw failure;
    return { removed };
  }

  /** Whether anything was started for this copy, so that there is something to take down. */
  const has = identity => records.read(nameOf(identity)) !== null;
  const any = () => records.list().length > 0;

  return { preflight, start, init, up, env, status, down, prune, has, any };
}
