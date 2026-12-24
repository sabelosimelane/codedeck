// Needs Docker. A round of a crew with a scripted agent over a project with a service: nothing runs
// once it is reported, the next round has it again, and leaving removes it all.
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { BRIEF, project, TWO_PHASES } from '../../test-support/project.js';
import { git, writeFiles } from '../../test-support/repo.js';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let made;
let prefix;

/** The containers, volumes and networks of this crew run, and of no other. */
const left = () => ['ps -a --format {{.Names}}', 'volume ls --format {{.Name}}', 'network ls --format {{.Name}}']
  .flatMap(command => docker(...command.split(' ')).split('\n')).filter(name => name.startsWith(prefix));

afterAll(async () => {
  if (prefix) docker('compose', '-p', `${prefix}-m1`, 'down', '-v', '--remove-orphans');
  await made?.remove();
});

describe('the services of a crew', () => {
  it('run while it builds, not between rounds, and are gone when it leaves', async () => {
    made = project({ plan: TWO_PHASES, checks: { piece: ['test -n "$DATABASE_URL"'] } });
    writeFiles(made.worktree, {
      'compose.yml': `
services:
  db:
    image: redis:7-alpine
    ports: ["6379:6379"]
    volumes: ["data:/data"]
volumes: { data: {} }
`,
      'crew.json': JSON.stringify({
        version: 1, env: { DATABASE_URL: 'redis://127.0.0.1:${services.db.6379}' },
        services: { compose: 'compose.yml', include: ['db'], memoryMb: 128 }, checks: { piece: ['test -n "$DATABASE_URL"'] },
      }),
    });
    git(made.worktree, 'add', 'compose.yml', 'crew.json');
    git(made.worktree, 'commit', '-q', '--no-verify', '-m', 'services');
    const crew = await made.crew();
    const during = [];
    const watch = line => { if (line.includes(' merged')) during.push(...left()); };
    made.printed.push = watch;

    crew.post({ type: 'brief', brief: BRIEF });
    expect(await crew.advance()).toEqual({ status: 'continue' });
    prefix = `cdcrew-${made.rows('crew_runs')[0].id.slice(0, 8)}`;
    expect(left()).toEqual([]);

    crew.post({ type: 'brief', brief: BRIEF });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(during.some(name => name.startsWith(prefix))).toBe(true);
    expect(left()).toEqual([]);
    await crew.leave();

    expect(left()).toEqual([]);
    expect(git(made.main, 'worktree', 'list').split('\n')).toHaveLength(2);
  }, 170_000);
});
