/**
 * The ports of `ports` (Spec §6.2). Each one held is a file named after it that holds its owner, made
 * only if it does not exist, so two processes can never be given the same one.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { absolute, demand, integer } from '../guard.js';

export const COMPOSE_PROJECT = /^cdcrew-[0-9a-f]{8}-[a-z0-9]+$/;
const FIRST = 20000;
const COUNT = 10000;

const listens = (port, host) => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', error => (['EADDRINUSE', 'EACCES'].includes(error.code) ? resolve(false) : reject(error)));
  server.listen(port, host, () => server.close(() => resolve(true)));
});

export async function isPortFree(port) {
  return await listens(port, '127.0.0.1') && listens(port, '0.0.0.0');
}

function held(folder) {
  let names;
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.map(name => {
    const port = integer(Number(name), `the port reservation ${name} in ${folder}: its name`, FIRST, FIRST + COUNT - 1);
    let owner;
    try {
      owner = readFileSync(path.join(folder, name), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null; // released meanwhile
      throw error;
    }
    demand(COMPOSE_PROJECT.test(owner), `the port reservation ${name} in ${folder} does not name a Compose project`);
    return { port, owner };
  }).filter(Boolean);
}

export const reservationOwners = folder => [...new Set(held(folder).map(entry => entry.owner))].sort();

export function releasePorts(folder, owner, keep = []) {
  for (const entry of held(folder)) {
    if (entry.owner === owner && !keep.includes(entry.port)) rmSync(path.join(folder, String(entry.port)), { force: true });
  }
}

export async function reservePorts(folder, owner, count, { isFree = isPortFree, random = Math.random } = {}) {
  absolute(folder, 'reservePorts: folder');
  demand(COMPOSE_PROJECT.test(owner), 'reservePorts: owner must be a Compose project of a crew');
  integer(count, 'reservePorts: count', 0, 10);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const taken = [];
  const start = Math.floor(random() * COUNT);
  for (let step = 0; step < COUNT && taken.length < count; step += 1) {
    const port = FIRST + ((start + step) % COUNT);
    const file = path.join(folder, String(port));
    try {
      writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    if (await isFree(port)) taken.push(port);
    else rmSync(file);
  }
  if (taken.length < count) {
    for (const port of taken) rmSync(path.join(folder, String(port)), { force: true });
    throw new Error(`there is no free port between ${FIRST} and ${FIRST + COUNT - 1}`);
  }
  return taken;
}
