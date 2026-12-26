import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { loadProjectConfig, validateProjectConfig } from '../src/config.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const full = () => ({
  version: 1,
  setup: ['npm ci'],
  copy: ['.env.local'],
  ports: ['APP_PORT'],
  env: { DATABASE_URL: 'postgres://app:app@127.0.0.1:${services.db.5432}/app', APP_URL: 'http://127.0.0.1:${ports.APP_PORT}' },
  services: { compose: 'compose.yml', include: ['db'], memoryMb: 512, init: ['npm run db:migrate'] },
  checks: { piece: ['npm test'], final: ['npm run test:integration'] },
  sharedPaths: ['package.json'],
  knownPortUses: [{ path: 'docs/ports.txt', reason: 'prose' }],
});

const problemsOf = value => {
  try {
    validateProjectConfig(value);
  } catch (error) {
    if (!Array.isArray(error.problems)) throw error;
    return error.problems;
  }
  return [];
};

const changed = change => {
  const value = full();
  change(value);
  return problemsOf(value);
};

const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));

describe('crew.json', () => {
  it('accepts every field', () => {
    expect(validateProjectConfig(full())).toEqual(full());
  });

  it('opts this repository into the targeted changed-file check in manual mode too', () => {
    expect(loadProjectConfig(path.resolve(import.meta.dirname, '../..')).checks.changed).toBe(true);
  });

  it.each([null, 'true', 1, [], {}])('refuses a non-boolean checks.changed %#', value => {
    expect(changed(c => { c.checks.changed = value; })).toEqual(['checks.changed: must be a boolean']);
  });

  it('fills what may be absent, and the final check is then the piece check', () => {
    expect(validateProjectConfig({ version: 1, checks: { piece: ['npm test'] } })).toEqual({
      version: 1, setup: [], copy: [], ports: [], env: {}, services: null,
      checks: { piece: ['npm test'], final: ['npm test'] }, sharedPaths: [], knownPortUses: [],
    });
    expect(validateProjectConfig({ ...full(), services: { compose: 'compose.yml', include: ['db'], memoryMb: 512 } }).services.init).toEqual([]);
  });

  it.each([
    ['version', c => delete c.version],
    ['checks', c => delete c.checks],
    ['checks.piece', c => delete c.checks.piece],
    ['services.compose', c => delete c.services.compose],
    ['services.include', c => delete c.services.include],
    ['services.memoryMb', c => delete c.services.memoryMb],
    ['knownPortUses[0].path', c => delete c.knownPortUses[0].path],
    ['knownPortUses[0].reason', c => delete c.knownPortUses[0].reason],
  ])('requires %s', (at, change) => {
    expect(changed(change)).toEqual([expect.stringContaining(`${at}: `)]);
  });

  it.each([
    ['version', c => { c.version = '1'; }], ['setup', c => { c.setup = 'npm ci'; }], ['setup[0]', c => { c.setup = [1]; }],
    ['copy', c => { c.copy = {}; }], ['copy[0]', c => { c.copy = [null]; }], ['ports', c => { c.ports = 'APP_PORT'; delete c.env.APP_URL; }],
    ['ports[0]', c => { c.ports = [1]; delete c.env.APP_URL; }], ['env', c => { c.env = []; }],
    ['env.DATABASE_URL', c => { c.env.DATABASE_URL = 5; }], ['services', c => { c.services = []; }],
    ['services.compose', c => { c.services.compose = 1; }], ['services.include', c => { c.services.include = 'db'; }],
    ['services.include[0]', c => { c.services.include = [2]; }], ['services.memoryMb', c => { c.services.memoryMb = '512'; }],
    ['services.init', c => { c.services.init = 'x'; }], ['services.init[0]', c => { c.services.init = [false]; }],
    ['checks', c => { c.checks = []; }], ['checks.piece', c => { c.checks.piece = 'npm test'; }],
    ['checks.final', c => { c.checks.final = null; }], ['sharedPaths', c => { c.sharedPaths = 'x'; }],
    ['sharedPaths[0]', c => { c.sharedPaths = [3]; }], ['knownPortUses', c => { c.knownPortUses = {}; }],
    ['knownPortUses[0]', c => { c.knownPortUses = ['x']; }], ['knownPortUses[0].path', c => { c.knownPortUses[0].path = 1; }],
    ['knownPortUses[0].reason', c => { c.knownPortUses[0].reason = ''; }],
  ])('refuses the wrong type at %s', (at, change) => {
    expect(changed(change)).toEqual([expect.stringContaining(`${at}: `)]);
  });

  const command = c => `echo ${'x'.repeat(c - 5)}`;
  it.each([
    ['setup', n => c => { c.setup = many(n, () => 'true'); }, 0, 10],
    ['copy', n => c => { c.copy = many(n, i => `f${i}`); }, 0, 50],
    ['ports', n => c => { c.ports = ['APP_PORT', ...many(n - 1, i => `P${i}`)].slice(0, n); if (n === 0) delete c.env.APP_URL; }, 0, 10],
    ['env', n => c => { c.env = Object.fromEntries(many(n, i => [`V${i}`, 'x'])); }, 0, 50],
    ['services.include', n => c => { c.services.include = many(n, i => `s${i}`); c.env = {}; }, 1, 10],
    ['services.init', n => c => { c.services.init = many(n, () => 'true'); }, 0, 10],
    ['checks.piece', n => c => { c.checks.piece = many(n, () => 'true'); }, 1, 10],
    ['checks.final', n => c => { c.checks.final = many(n, () => 'true'); }, 1, 10],
    ['sharedPaths', n => c => { c.sharedPaths = many(n, i => `f${i}`); }, 0, 30],
    ['knownPortUses', n => c => { c.knownPortUses = many(n, i => ({ path: `f${i}`, reason: 'why' })); }, 0, 50],
  ])('keeps %s within its count', (at, make, least, most) => {
    expect(changed(make(least))).toEqual([]);
    expect(changed(make(most))).toEqual([]);
    expect(changed(make(most + 1))).toEqual([expect.stringContaining(`${at}: `)]);
    if (least > 0) expect(changed(make(least - 1))).toEqual([expect.stringContaining(`${at}: `)]);
  });

  it.each([
    ['setup[0]', (c, v) => { c.setup = [v]; }], ['services.init[0]', (c, v) => { c.services.init = [v]; }],
    ['checks.piece[0]', (c, v) => { c.checks.piece = [v]; }], ['checks.final[0]', (c, v) => { c.checks.final = [v]; }],
  ])('keeps the command %s to 1–1000 characters on one line', (at, set) => {
    expect(changed(c => set(c, 'x'))).toEqual([]);
    expect(changed(c => set(c, command(1000)))).toEqual([]);
    for (const bad of ['', '   ', command(1001), 'a\nb', 'a\rb', 'a\0b']) {
      expect(changed(c => set(c, bad))).toEqual([expect.stringContaining(`${at}: `)]);
    }
  });

  it.each([
    ['copy[0]', (c, v) => { c.copy = [v]; }], ['services.compose', (c, v) => { c.services.compose = v; }],
    ['sharedPaths[0]', (c, v) => { c.sharedPaths = [v]; }], ['knownPortUses[0].path', (c, v) => { c.knownPortUses[0].path = v; }],
  ])('refuses a path that is not relative inside the repository at %s', (at, set) => {
    for (const bad of ['', '/etc/hosts', '../x', 'a/../../x', 'a/..', '~/x', '.', 'a\nb']) {
      expect(changed(c => set(c, bad))).toEqual([expect.stringContaining(`${at}: `)]);
    }
    expect(changed(c => set(c, 'a/..b/c'))).toEqual([]);
  });

  it('keeps names and numbers to their form', () => {
    for (const bad of ['app_port', 'A-B', '', 'A B']) expect(changed(c => { c.ports = ['APP_PORT', bad]; })).toEqual([expect.stringContaining('ports[1]: ')]);
    expect(changed(c => { c.ports = ['APP_PORT', 'APP_PORT']; })).toEqual([expect.stringContaining('ports[1]: ')]);
    for (const bad of ['1X', 'A-B', 'A B', '']) expect(changed(c => { c.env[bad] = 'x'; })).toEqual([expect.stringContaining(`env.${bad}: `)]);
    expect(changed(c => { c.ports = ['APP_PORT', '1A']; })).toEqual([expect.stringContaining('ports[1]: ')]);
    expect(changed(c => { c.env.APP_PORT = 'x'; })).toEqual([expect.stringContaining('env.APP_PORT: ')]);
    expect(changed(c => { c.env.X = 'a\0b'; })).toEqual([expect.stringContaining('env.X: ')]);
    for (const bad of [127, 16385, 512.5]) expect(changed(c => { c.services.memoryMb = bad; })).toEqual([expect.stringContaining('services.memoryMb: ')]);
    for (const good of [128, 16384]) expect(changed(c => { c.services.memoryMb = good; })).toEqual([]);
    for (const bad of ['', '-db', 'a b']) expect(changed(c => { c.services.include = ['db', bad]; })).toEqual([expect.stringContaining('services.include[1]: ')]);
    expect(changed(c => { c.version = 2; })).toEqual([expect.stringContaining('version: ')]);
  });

  it('refuses a template that names nothing', () => {
    for (const bad of ['${HOME}', '${ports.NOPE}', '${services.db}', '${services.db.x}', '${services.db.0}', '${unclosed']) {
      expect(changed(c => { c.env.X = bad; })).toEqual([expect.stringContaining('env.X: ')]);
    }
    expect(changed(c => { c.env.X = '${ports.NOPE}'; delete c.services; delete c.env.DATABASE_URL; })).toEqual([expect.stringContaining('env.X: ')]);
    expect(changed(c => { delete c.services; })).toEqual([expect.stringContaining('env.DATABASE_URL: ')]);
  });

  it('refuses unknown fields at every level', () => {
    expect(changed(c => { c.extra = 1; c.services.extra = 1; c.checks.extra = 1; c.knownPortUses[0].extra = 1; })).toEqual([
      expect.stringContaining('extra: '), expect.stringContaining('services.extra: '),
      expect.stringContaining('checks.extra: '), expect.stringContaining('knownPortUses[0].extra: '),
    ]);
  });

  it('reports every problem at once', () => {
    const problems = changed(c => { c.version = 3; c.setup = [1, '']; c.ports = ['a']; delete c.env.APP_URL; delete c.checks.piece; });
    expect(problems.map(p => p.split(':')[0])).toEqual(['version', 'setup[0]', 'setup[1]', 'ports[0]', 'checks.piece']);
  });

  it('refuses a document that is not an object', () => {
    for (const bad of [null, [], 'x']) expect(problemsOf(bad)).toEqual([expect.stringContaining('crew.json: ')]);
  });
});

describe('loading crew.json', () => {
  let folder;
  beforeEach(() => { folder = temporaryFolder(); });
  afterEach(() => folder.remove());

  it('names where it looked and shows the smallest valid file when there is none', () => {
    let message = '';
    try { loadProjectConfig(folder.root); } catch (error) { message = error.message; }
    expect(message).toContain(path.join(folder.root, 'crew.json'));
    const smallest = JSON.parse(message.slice(message.indexOf('{')));
    expect(() => validateProjectConfig(smallest)).not.toThrow();
  });

  it('names the file when it is not JSON or not valid', () => {
    writeFiles(folder.root, { 'crew.json': '{' });
    expect(() => loadProjectConfig(folder.root)).toThrow(/crew\.json.*not JSON/);
    writeFiles(folder.root, { 'crew.json': '{"version":1}' });
    expect(() => loadProjectConfig(folder.root)).toThrow(/crew\.json[\s\S]*checks: /);
  });

  it('reads a valid file', () => {
    writeFiles(folder.root, { 'crew.json': JSON.stringify(full()) });
    expect(loadProjectConfig(folder.root)).toEqual(full());
  });

  it('refuses a root that is not an absolute path', () => {
    expect(() => loadProjectConfig('app')).toThrow(/root/);
  });
});
