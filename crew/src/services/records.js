/** One record for each copy of a project's services, in the crew folder. */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand, integer, isObject } from '../guard.js';
import { COMPOSE_PROJECT } from './ports.js';

const STATUS = ['starting', 'up', 'failed'];

function guard(value, file) {
  const at = field => `the record ${file}: ${field}`;
  demand(isObject(value), `the record ${file} must be an object`);
  demand(value.composeProject === path.basename(file, '.json') && COMPOSE_PROJECT.test(value.composeProject), at('composeProject must be the name of the file'));
  absolute(value.worktree, at('worktree'));
  demand(STATUS.includes(value.status), at(`status must be one of ${STATUS.join(', ')}`));
  demand(isObject(value.ports), at('ports must be an object'));
  for (const [name, port] of Object.entries(value.ports)) integer(port, at(`ports.${name}`), 1, 65535);
  if (value.composeFile !== null) absolute(value.composeFile, at('composeFile'));
  demand(value.services === null || isObject(value.services), at('services must be an object or null'));
  demand((value.services === null) === (value.composeFile === null), at('services and composeFile are set together'));
  for (const ports of Object.values(value.services ?? {})) {
    demand(Array.isArray(ports), at('services must list ports'));
    for (const port of ports) {
      integer(port?.target, at('services: target'), 1, 65535);
      demand(['tcp', 'udp', 'sctp'].includes(port.protocol), at('services: protocol is unknown'));
    }
  }
  return value;
}

export function createRecords(folder) {
  absolute(folder, 'createRecords: folder');
  const fileOf = name => {
    demand(COMPOSE_PROJECT.test(name), 'a record is named after a Compose project of a crew');
    return path.join(folder, `${name}.json`);
  };
  const read = name => {
    const file = fileOf(name);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let value;
    try {
      value = JSON.parse(source);
    } catch {
      throw new Error(`the record ${file} is not JSON`);
    }
    return guard(value, file);
  };
  return {
    read,
    write(record) {
      const file = fileOf(record.composeProject);
      guard(record, file);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(record), { mode: 0o600 });
      renameSync(`${file}.${process.pid}.tmp`, file);
    },
    remove(name) {
      rmSync(fileOf(name), { force: true });
    },
    list() {
      let names;
      try {
        names = readdirSync(folder);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      return names.filter(name => name.endsWith('.json')).map(name => read(name.slice(0, -'.json'.length))).filter(Boolean);
    },
  };
}
