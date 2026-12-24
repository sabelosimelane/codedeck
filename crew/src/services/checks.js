/** What must hold before several copies of a compose file may run side by side (Spec §6.3). */
import path from 'node:path';
import { demand, integer, isObject, text } from '../guard.js';

const MINIMUM = [2, 24, 4];

const service = (parsed, name) => {
  demand(isObject(parsed?.services), 'compose configuration: services must be an object');
  const found = parsed.services[name];
  demand(isObject(found), `compose configuration: service "${name}" must be an object`);
  return found;
};

const listOf = (value, what) => {
  if (value === undefined || value === null) return [];
  demand(Array.isArray(value), `compose configuration: ${what} must be a list`);
  return value;
};

const mapOf = (value, what) => {
  if (value === undefined || value === null) return {};
  demand(isObject(value), `compose configuration: ${what} must be an object`);
  return value;
};

/** The services named, and every service starting them starts too. */
export function includedServices(parsed, include) {
  demand(isObject(parsed?.services), 'compose configuration: services must be an object');
  const found = include.filter(name => Object.hasOwn(parsed.services, name));
  for (let index = 0; index < found.length; index += 1) {
    const given = service(parsed, found[index]);
    const before = name => text(name, `compose configuration: a dependency of "${found[index]}"`).split(':')[0];
    const needed = [
      ...Object.keys(mapOf(given.depends_on, `depends_on of "${found[index]}"`)),
      ...listOf(given.links, `links of "${found[index]}"`).map(before),
      ...listOf(given.volumes_from, `volumes_from of "${found[index]}"`).filter(entry => !String(entry).startsWith('container:')).map(before),
      ...(String(given.network_mode).startsWith('service:') ? [given.network_mode.slice('service:'.length)] : []),
    ];
    for (const name of needed) if (Object.hasOwn(parsed.services, name) && !found.includes(name)) found.push(name);
  }
  return found;
}

/** Why a volume or network of this name would be shared between copies, or null. */
function sharedName(kind, key, definitions, probe) {
  const definition = mapOf(definitions, `${kind}s`)[key];
  if (definition === undefined && kind === 'network' && key === 'default') return null;
  demand(isObject(definition), `compose configuration: ${kind} "${key}" is not declared`);
  if (definition.external) return `external ${kind} "${key}"`;
  return definition.name === `${probe}_${key}` ? null : `${kind} "${key}", which has a fixed name`;
}

export function composeProblems({ parsed, include, probe, composeDirectory, worktree }) {
  const names = includedServices(parsed, include);
  const problems = include.filter(name => !Object.hasOwn(parsed.services, name))
    .map(name => `the service "${name}" of services.include is not in the compose file`);
  for (const name of names) {
    const given = service(parsed, name);
    const shares = what => problems.push(`the service "${name}" uses ${what}, which copies of the project would share`);
    if (given.network_mode === 'host') shares('host networking');
    for (const volume of listOf(given.volumes, `volumes of "${name}"`)) {
      demand(isObject(volume), `compose configuration: a volume of "${name}" must be an object`);
      if (volume.type === 'volume' && volume.source) {
        const why = sharedName('volume', volume.source, parsed.volumes, probe);
        if (why) shares(why);
      } else if (volume.type === 'bind') {
        const source = text(volume.source, `compose configuration: the source of a volume of "${name}"`);
        if (path.isAbsolute(source) || source.startsWith('~')) shares(`the absolute bind mount ${source}`);
        else if (path.relative(worktree, path.resolve(composeDirectory, source)).split(path.sep)[0] === '..') {
          shares(`the bind mount ${source}, which leads outside the worktree`);
        }
      }
    }
    for (const network of Object.keys(mapOf(given.networks, `networks of "${name}"`))) {
      const why = sharedName('network', network, parsed.networks, probe);
      if (why) shares(why);
    }
  }
  return problems;
}

/** Container ports to publish for each service, and the host ports the file publishes now. */
export function publishedPorts(parsed, names) {
  const services = {};
  const hostPorts = new Set();
  for (const name of names) {
    const ports = [];
    for (const port of listOf(service(parsed, name).ports, `ports of "${name}"`)) {
      demand(isObject(port), `compose configuration: a port of "${name}" must be an object`);
      const target = integer(port.target, `compose configuration: the target of a port of "${name}"`, 1, 65535);
      const protocol = port.protocol ?? 'tcp';
      demand(['tcp', 'udp', 'sctp'].includes(protocol), `compose configuration: the protocol of a port of "${name}" is unknown`);
      if (!ports.some(other => other.target === target && other.protocol === protocol)) ports.push({ target, protocol });
      if (port.published === undefined || port.published === '') continue;
      const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(String(port.published));
      demand(range, `compose configuration: the published port of "${name}" is not a port`);
      const [first, last] = [Number(range[1]), Number(range[2] ?? range[1])];
      demand(first <= last && last <= 65535, `compose configuration: the published range of "${name}" is not one`);
      for (let value = first; value <= last; value += 1) if (value > 0) hostPorts.add(value);
    }
    services[name] = ports;
  }
  return { services, hostPorts: [...hostPorts].sort((a, b) => a - b) };
}

export function memoryProblem({ active, memoryMb, dockerBytes }) {
  integer(active, 'active', 1, 8);
  integer(memoryMb, 'memoryMb', 1, 16384);
  integer(dockerBytes, 'dockerBytes', 1, Number.MAX_SAFE_INTEGER);
  const dockerMb = Math.floor(dockerBytes / (1024 * 1024));
  const needed = active * memoryMb;
  if (needed <= dockerMb * 0.75) return null;
  return `the services need ${needed} MB (${active} × services.memoryMb ${memoryMb}), more than 75% of the ${dockerMb} MB Docker reports`;
}

export function composeVersionProblem(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  demand(match, 'the Compose version Docker reports cannot be read');
  for (let index = 0; index < 3; index += 1) {
    const difference = Number(match[index + 1]) - MINIMUM[index];
    if (difference > 0) return null;
    if (difference < 0) return `Docker Compose ${match[0]} is too old: ${MINIMUM.join('.')} or later is needed`;
  }
  return null;
}
