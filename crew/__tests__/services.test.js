import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validateProjectConfig } from '../src/config.js';
import { createServices } from '../src/services/stack.js';
import { composeDocument, fakeDocker, SECRET } from '../test-support/fake-docker.js';
import { repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const config = (change = {}) => JSON.stringify({
  version: 1,
  ports: ['APP_PORT'],
  env: { DATABASE_URL: 'postgres://app@127.0.0.1:${services.db.5432}/app' },
  services: { compose: 'compose.yml', include: ['db'], memoryMb: 512, init: ['printf "%s" "$DATABASE_URL" > initialised.txt'] },
  checks: { piece: ['true'] },
  ...change,
});

let folder, home, app, fake, services;
beforeEach(() => {
  folder = temporaryFolder();
  home = path.join(folder.root, 'home');
  app = repository(folder.root, { 'crew.json': config(), 'compose.yml': 'services: {}\n' });
  fake = fakeDocker();
  services = createServices({ home, docker: fake.docker });
});
afterEach(() => folder.remove());

const project = root => `cdcrew-${createHash('sha256').update(root).digest('hex').slice(0, 8)}-wt`;
const everyFile = root => (existsSync(root) ? readdirSync(root, { withFileTypes: true, recursive: true }) : [])
  .filter(e => e.isFile()).map(e => readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n');
const failure = async promise => promise.then(() => { throw new Error('it succeeded'); }, error => error);

describe('services up', () => {
  it('starts the included services under the worktree\'s own project, with the override', async () => {
    const result = await services.up(app);
    expect(result.composeProject).toBe(project(app));
    expect(result.env.DATABASE_URL).toBe('postgres://app@127.0.0.1:55001/app');
    const port = Number(result.env.APP_PORT);
    expect(port >= 20000 && port <= 29999).toBe(true);
    const up = fake.state.calls.find(c => c.args.includes('up'));
    const override = path.join(home, 'stacks', `${project(app)}.override.yml`);
    expect(up.args).toEqual(['compose', '-p', project(app), '-f', path.join(app, 'compose.yml'), '-f', override, 'up', '-d', '--wait', '--wait-timeout', '120', 'db']);
    expect(up.env.APP_PORT).toBe(String(port));
    expect(readFileSync(override, 'utf8')).toContain('ports: !override ["127.0.0.1::5432"]');
    expect(readFileSync(path.join(app, 'initialised.txt'), 'utf8')).toBe(result.env.DATABASE_URL);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(home, 'stacks', `${project(app)}.json`)).mode & 0o777).toBe(0o600);
  });

  it('keeps its ports when run again, and takes a subfolder for the worktree', async () => {
    writeFiles(app, { 'src/a.js': '' });
    const before = (await services.up(app)).env.APP_PORT;
    expect((await services.up(path.join(app, 'src'))).env.APP_PORT).toBe(before);
    expect(readdirSync(path.join(home, 'ports'))).toEqual([before]);
  });

  it('gives a project without services only its ports', async () => {
    writeFiles(app, { 'crew.json': config({ services: undefined, env: { URL: 'http://127.0.0.1:${ports.APP_PORT}' } }) });
    const { env } = await services.up(app);
    expect(env.URL).toBe(`http://127.0.0.1:${env.APP_PORT}`);
    expect(await services.env(app)).toEqual(env);
    await services.down(app);
    expect(fake.state.calls).toEqual([]);
    expect(readdirSync(path.join(home, 'ports'))).toEqual([]);
  });

  it('refuses with every finding at once, before anything is started or recorded', async () => {
    writeFiles(app, {
      'crew.json': config({ env: { A: '${services.cache.6379}', B: '${services.db.9999}' }, services: { compose: 'compose.yml', include: ['db'], memoryMb: 16384 } }),
    });
    fake.state.version = '2.20.0';
    fake.state.document = name => {
      const document = composeDocument(name);
      document.services.db.network_mode = 'host';
      return document;
    };
    const { execFileSync } = await import('node:child_process');
    writeFileSync(path.join(app, 'db.test.js'), 'connect(5432)\n');
    execFileSync('git', ['-C', app, 'add', 'db.test.js']);
    const error = await failure(services.up(app));
    expect(error.problems).toEqual([
      expect.stringMatching(/Compose 2\.20\.0 is too old/),
      expect.stringMatching(/"db".*host networking/),
      expect.stringMatching(/16384 MB.*75%/),
      expect.stringMatching(/db\.test\.js:1 .*5432.*knownPortUses/),
      expect.stringMatching(/env\.A: .*"cache"/),
      expect.stringMatching(/env\.B: .*9999/),
    ]);
    expect(fake.verbs()).not.toContain('up');
    expect(existsSync(path.join(home, 'stacks'))).toBe(false);
  });

  it('counts every member that may run at once', async () => {
    fake.state.memory = 1024 * 1024 * 1024;
    expect((await failure(services.preflight(app, { active: 2 }))).message).toMatch(/1024 MB \(2 × services\.memoryMb 512\)/);
    await expect(services.preflight(app, { active: 1 })).resolves.toBeDefined();
  });

  it.each([
    ['missing', state => { state.missing = true; }, /Docker is not installed/],
    ['without Compose', state => { state.fail.version = 'unknown command compose'; }, /Compose is not available/],
    ['not running', state => { state.fail.info = 'Cannot connect to the Docker daemon'; }, /not running.*Cannot connect/],
  ])('refuses when Docker is %s, and does not fall back', async (_, change, finding) => {
    change(fake.state);
    expect((await failure(services.up(app))).message).toMatch(finding);
    expect(fake.verbs()).not.toContain('up');
  });

  it('refuses a compose file Git does not track', async () => {
    writeFiles(app, { 'crew.json': config({ services: { compose: 'other.yml', include: ['db'], memoryMb: 512 } }), 'other.yml': '' });
    expect((await failure(services.up(app))).message).toMatch(/other\.yml.*not tracked/);
  });

  it('never repeats what the configuration output holds', async () => {
    const result = await services.up(app);
    for (const verb of ['config', 'up', 'down']) {
      fake.state.fail = { [verb]: 'it broke' };
      const error = await failure(verb === 'down' ? services.down(app) : services.up(app));
      expect(error.message).toContain('it broke');
      expect(`${error.message}${error.stack}${JSON.stringify(error)}`).not.toContain(SECRET);
    }
    fake.state.fail = {};
    fake.state.document = () => `{ "${SECRET}" `;
    const docker = async args => (args.includes('config') ? { code: 0, stdout: `{${SECRET}`, stderr: '' } : fake.docker(args));
    const error = await failure(createServices({ home, docker }).up(app));
    expect(`${error.message}${error.stack}`).not.toContain(SECRET);
    expect(`${everyFile(home)}${JSON.stringify(result)}`).not.toContain(SECRET);
  });

  it('reports a failing services.init with its command, exit code and output', async () => {
    writeFiles(app, { 'crew.json': config({ services: { compose: 'compose.yml', include: ['db'], memoryMb: 512, init: ['echo no table; exit 3', 'touch second'] } }) });
    const error = await failure(services.up(app));
    expect(error.message).toMatch(/echo no table; exit 3[\s\S]*exit code 3[\s\S]*no table/);
    expect(existsSync(path.join(app, 'second'))).toBe(false);
    expect((await services.status(app)).status).toBe('failed');
  });
});

describe('the environment', () => {
  it('reads the ports again each time, so a restarted container\'s new port is used', async () => {
    await services.up(app);
    fake.state.ports.set(`${project(app)}/db/5432`, 60123);
    expect((await services.env(app)).DATABASE_URL).toBe('postgres://app@127.0.0.1:60123/app');
  });

  it('refuses a worktree whose services were never started', async () => {
    expect((await failure(services.env(app))).message).toMatch(/services up/);
  });

  it('refuses when the port cannot be read', async () => {
    await services.up(app);
    fake.state.projects.clear();
    expect((await failure(services.env(app))).message).toMatch(/port 5432 of the service "db"/);
  });
});

describe('status and down', () => {
  it('reports each service, then nothing after down, which may be repeated', async () => {
    await services.up(app);
    const { env } = await services.up(app);
    expect(await services.status(app)).toEqual({
      composeProject: project(app), status: 'up', ports: { APP_PORT: Number(env.APP_PORT) },
      services: [{ service: 'db', state: 'running', health: 'healthy', published: [55001] }],
    });
    fake.state.projects.add('cdcrew-ffffffff-wt').add('billing');
    await services.down(app);
    await services.down(app);
    expect([...fake.state.projects]).toEqual(['cdcrew-ffffffff-wt', 'billing']);
    const down = fake.state.calls.filter(c => c.args.includes('down'));
    expect(down[0].args).toEqual(['compose', '-p', project(app), 'down', '-v', '--remove-orphans']);
    expect(await services.status(app)).toEqual({ composeProject: project(app), status: 'down', ports: {}, services: [] });
    expect(readdirSync(path.join(home, 'ports'))).toEqual([]);
  });

  it('keeps the record when down fails', async () => {
    await services.up(app);
    fake.state.fail.down = 'daemon gone';
    await failure(services.down(app));
    expect((await services.status(app)).status).toBe('up');
  });

  it.each([
    ['composeProject', 'billing'], ['worktree', 'app'], ['status', 'gone'], ['ports', { APP_PORT: 'x' }],
    ['composeFile', 'compose.yml'], ['services', { db: [{ target: 'x', protocol: 'tcp' }] }],
  ])('refuses a record whose %s is wrong, without the value', async (field, value) => {
    await services.up(app);
    const file = path.join(home, 'stacks', `${project(app)}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), [field]: value }));
    const error = await failure(services.status(app));
    expect(error.message).toContain(field);
    expect(error.message).toContain(path.basename(file));
  });
});

describe('prune', () => {
  it('needs no Docker on a machine without it, unless services were started there', async () => {
    fake.state.missing = true;
    await expect(services.prune()).resolves.toEqual({ removed: [] });
    fake.state.missing = false;
    const other = repository(folder.root, { 'crew.json': config(), 'compose.yml': '' }, 'other');
    await services.up(other);
    rmSync(other, { recursive: true });
    fake.state.missing = true;
    expect((await failure(services.prune())).message).toMatch(/Docker is not installed/);
  });

  it('removes Compose projects of crews that no longer live, and no others', async () => {
    const other = repository(folder.root, { 'crew.json': config(), 'compose.yml': '' }, 'other');
    await services.up(app);
    await services.up(other);
    fake.state.projects.add('cdcrew-ffffffff-m1').add('billing').add('cdcrew-mine');
    fake.state.volumeProjects.add('cdcrew-eeeeeeee-m2').add('reports');
    rmSync(other, { recursive: true });
    const { removed } = await services.prune();
    expect(removed.sort()).toEqual([project(other), 'cdcrew-eeeeeeee-m2', 'cdcrew-ffffffff-m1'].sort());
    expect([...fake.state.projects].sort()).toEqual(['cdcrew-mine', 'billing', project(app)].sort());
    expect([...fake.state.volumeProjects]).toEqual(['reports']);
    expect(readdirSync(path.join(home, 'stacks')).filter(f => f.endsWith('.json'))).toEqual([`${project(app)}.json`]);
    expect(readdirSync(path.join(home, 'ports'))).toHaveLength(1);
    expect(fake.state.calls.find(c => c.args.includes('ls')).args).toContain('-a');
  });
});

describe('with the settings a round started with', () => {
  it('gives the environment and runs services.init from those, not from the edited file', async () => {
    const stored = validateProjectConfig(JSON.parse(config({ env: { URL: 'http://127.0.0.1:${ports.APP_PORT}' } })));
    await services.up(app, { config: stored });
    writeFiles(app, { 'crew.json': config({ ports: ['APP_PORT', 'ADDED_PORT'], env: { OTHER: 'x' }, services: { compose: 'compose.yml', include: ['db'], memoryMb: 512, init: ['false'] } }) });
    const env = await services.env(app, { config: stored });
    expect(Object.keys(env).sort()).toEqual(['APP_PORT', 'URL']);
    await expect(services.init(app, { config: stored })).resolves.toBeUndefined();
  });
});
