// Needs Docker (`npm run test:docker`). Two copies of a project whose compose file fixes a container
// name and a port, side by side. Everything made here is removed by its own project name.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig } from '../../src/config.js';
import { runDocker } from '../../src/services/docker.js';
import { createServices } from '../../src/services/stack.js';
import { createMemberWorktree } from '../../src/worktrees.js';
import { git, linkedWorktree, repository, temporaryFolder } from '../../test-support/repo.js';

const bin = fileURLToPath(new URL('../../bin/codedeck-crew.mjs', import.meta.url));
const SECRET = 'planted-secret-7f3a';
const COMPOSE = `
services:
  db:
    image: postgres:17-alpine
    container_name: crewtest-app-db
    environment: { POSTGRES_PASSWORD: ${SECRET} }
    ports: ["5432:5432"]
    volumes: ["data:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], interval: 1s, retries: 90 }
    depends_on: [cache]
  cache:
    image: redis:7-alpine
    container_name: crewtest-app-cache
    ports: ["6379:6379"]
volumes: { data: {} }
`;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sql = (project, statement) => docker('exec', `${project}-db-1`, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', statement);

let folder, user, one, two, projectOne, projectTwo;
const bystander = 'crewtest-bystander';
const output = [];

const crew = (worktree, ...args) => {
  const result = spawnSync(process.execPath, [bin, 'services', ...args, '--worktree', worktree], {
    encoding: 'utf8',
    // A home of its own for the crew folder; Docker keeps its settings and Compose plugin.
    env: { ...process.env, HOME: user, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(homedir(), '.docker') },
  });
  output.push(result.stdout, result.stderr);
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
};
const environment = worktree => JSON.parse(crew(worktree, 'env', '--json'));
const databasePort = worktree => Number(new URL(environment(worktree).DATABASE_URL).port);

beforeAll(() => {
  folder = temporaryFolder();
  user = path.join(folder.root, 'user');
  const main = repository(folder.root, {
    'compose.yml': COMPOSE,
    'crew.json': JSON.stringify({
      version: 1, ports: ['APP_PORT'],
      env: { DATABASE_URL: 'postgres://postgres@127.0.0.1:${services.db.5432}/postgres', CACHE_PORT: '${services.cache.6379}' },
      services: { compose: 'compose.yml', include: ['db'], memoryMb: 256 },
      checks: { piece: ['true'] },
    }),
  });
  one = linkedWorktree(main, 'one');
  two = linkedWorktree(main, 'two');
  docker('volume', 'create', '--label', `com.docker.compose.project=${bystander}`, `${bystander}_data`);
  // Named before anything starts, so that a failing start is cleaned up too.
  [projectOne, projectTwo] = [one, two].map(worktree => `cdcrew-${createHash('sha256').update(worktree).digest('hex').slice(0, 8)}-wt`);
  expect(crew(one, 'up')).toContain(`${projectOne}: up`);
  expect(crew(two, 'up')).toContain(`${projectTwo}: up`);
});

afterAll(() => {
  for (const project of [projectOne, projectTwo].filter(Boolean)) docker('compose', '-p', project, 'down', '-v', '--remove-orphans');
  docker('volume', 'rm', '-f', `${bystander}_data`);
  folder.remove();
});

describe('a compose file that cannot be copied', () => {
  it('is refused with every finding, before any worktree exists', async () => {
    const main = repository(folder.root, {
      'compose.yml': `
services:
  db:
    image: postgres:17-alpine
    ports: ["5432:5432"]
    volumes: ["data:/d", "/srv/data:/abs", "../up:/up"]
    networks: [default, outer]
    depends_on: [cache]
  cache:
    image: redis:7-alpine
    network_mode: host
volumes: { data: { name: crewtest-fixed } }
networks: { outer: { external: true, name: crewtest-outer } }
`,
      'db.test.js': 'connect("localhost:5432")\n',
      'crew.json': JSON.stringify({ version: 1, services: { compose: 'compose.yml', include: ['db'], memoryMb: 16384 }, checks: { piece: ['true'] } }),
    }, 'refused');
    const run = linkedWorktree(main, 'refused');
    const home = path.join(folder.root, 'refused-home');
    const error = await createMemberWorktree({
      runWorktree: run, commit: git(run, 'rev-parse', 'HEAD'), home, runId: '0a1b2c3d-0000-4000-8000-000000000000',
      memberId: 'm1', config: loadProjectConfig(run), services: createServices({ home }), active: 8,
    }).then(() => null, failure => failure);
    for (const finding of [/volume "data".*fixed name/, /absolute bind mount \/srv\/data/, /\.\.\/up.*outside the worktree/,
      /external network "outer"/, /"cache".*host networking/, /75%/, /db\.test\.js:1 .*5432/]) {
      expect(error.problems).toEqual(expect.arrayContaining([expect.stringMatching(finding)]));
    }
    expect(error.problems).toHaveLength(7);
    expect(git(main, 'worktree', 'list').split('\n')).toHaveLength(2);
    expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
  });
});

describe('two copies of one compose file', () => {
  it('run at once with different ports', () => {
    expect(projectOne).not.toBe(projectTwo);
    const [a, b] = [environment(one), environment(two)];
    expect(a.APP_PORT).not.toBe(b.APP_PORT);
    expect(a.CACHE_PORT).not.toBe(b.CACHE_PORT);
    expect(databasePort(one)).not.toBe(databasePort(two));
    expect(docker('port', `${projectOne}-db-1`, '5432/tcp')).toBe(`127.0.0.1:${databasePort(one)}`);
    expect(docker('port', `${projectTwo}-cache-1`, '6379/tcp')).toBe(`127.0.0.1:${b.CACHE_PORT}`);
    expect(crew(one, 'status')).toMatch(/db: running, healthy/);
  });

  it('keep their rows apart', () => {
    sql(projectOne, "create table notes (body text); insert into notes values ('from one')");
    sql(projectTwo, 'create table notes (body text)');
    expect(sql(projectOne, 'select body from notes')).toBe('from one');
    expect(sql(projectTwo, 'select count(*) from notes')).toBe('0');
  });

  it('give the new port after a restart', async () => {
    const before = databasePort(one);
    docker('stop', `${projectOne}-db-1`);
    // Held meanwhile, so that Docker cannot give the same port again.
    const holder = createServer();
    await new Promise((done, fail) => holder.once('error', fail).listen(before, '127.0.0.1', done));
    try {
      docker('start', `${projectOne}-db-1`);
      const after = databasePort(one);
      expect(after).not.toBe(before);
      expect(docker('port', `${projectOne}-db-1`, '5432/tcp')).toBe(`127.0.0.1:${after}`);
    } finally {
      await new Promise(done => holder.close(done));
    }
  });

  it('never log what the configuration holds', () => {
    const home = path.join(user, '.codedeck-crew');
    const files = readdirSync(home, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const entry of files) expect(readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).not.toContain(SECRET);
    expect(output.join('')).not.toContain(SECRET);
  });

  it('take down one without touching the others', () => {
    crew(one, 'down');
    const volumes = docker('volume', 'ls', '-q').split('\n');
    expect(volumes).not.toContain(`${projectOne}_data`);
    expect(volumes).toEqual(expect.arrayContaining([`${projectTwo}_data`, `${bystander}_data`]));
    expect(docker('ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${projectOne}`)).toBe('');
    expect(docker('network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${projectOne}`)).toBe('');
    expect(sql(projectTwo, 'select count(*) from notes')).toBe('0');
    crew(one, 'down');
  });

  it('are removed by prune once their worktree is gone', async () => {
    git(two, 'worktree', 'remove', '--force', two);
    expect(existsSync(two)).toBe(false);
    // Only this test's projects are shown to prune, so that it cannot remove a real crew of this machine.
    const mine = name => [projectOne, projectTwo].includes(name);
    const filtered = async (args, options) => {
      const result = await runDocker(args, options);
      if (args.includes('ls') && args[0] === 'compose') return { ...result, stdout: JSON.stringify(JSON.parse(result.stdout).filter(entry => mine(entry.Name))) };
      if (args[0] === 'volume') return { ...result, stdout: result.stdout.split('\n').filter(mine).join('\n') };
      return result;
    };
    const { removed } = await createServices({ home: path.join(user, '.codedeck-crew'), docker: filtered }).prune();
    expect(removed).toEqual([projectTwo]);
    expect(docker('ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${projectTwo}`)).toBe('');
    expect(docker('volume', 'ls', '-q').split('\n')).not.toContain(`${projectTwo}_data`);
  });
});
