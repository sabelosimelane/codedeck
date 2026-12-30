// A project with a linked worktree, a profile and a stand-in agent on PATH, for tests of whole
// rounds. Names are invented.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/board/db.js';
import { readRows } from '../src/board/rows.js';
import { openCrew } from '../src/crew.js';
import { profile } from './profile.js';
import { linkedWorktree, repository, temporaryFolder, writeFiles } from './repo.js';

export const BIN = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
const AGENT = fileURLToPath(new URL('./stand-in-agent.mjs', import.meta.url));
export const PHASE_1 = '## Phase 1: Login\n- [ ] Add the form\n- [ ] Check the password\n';
export const TWO_PHASES = `${PHASE_1}\n## Phase 2: Logout\n- [ ] Add the button\n`;
export const BRIEF = 'Read docs/todo.md and build its next phase.\n';

export function project({ plan = PHASE_1, checks = { piece: ['true'] }, mode = 'build', reporter = 'report', count = 1, limits = {}, sharedPaths, staffing = 'fixed' } = {}) {
  const folder = temporaryFolder('/tmp');
  const main = repository(folder.root, { 'docs/todo.md': plan, 'crew.json': JSON.stringify({ version: 1, checks, ...(sharedPaths && { sharedPaths }) }), '.gitignore': 'brief.md\n.codedeck/\n' });
  const worktree = linkedWorktree(main);
  writeFiles(worktree, { 'brief.md': BRIEF, 'started.txt': 'by the owner\n' });
  const home = path.join(folder.root, 'u', '.codedeck-crew');
  writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: {
    standard: profile({ staffing, members: [{ ...profile().members[0], count }], limits: { ...profile().limits, ...limits } }),
  } }) });
  // `claude` is the stand-in; `docker` must not be reached, as the project has no services.
  writeFiles(folder.root, {
    'bin/claude': `#!/bin/sh\nexec "${process.execPath}" "${AGENT}" "$@"\n`,
    'bin/docker': `#!/bin/sh\necho "$@" >> "${folder.root}/docker-calls"\nexit 1\n`,
  });
  for (const name of ['claude', 'docker']) chmodSync(path.join(folder.root, 'bin', name), 0o755);
  const env = {
    ...process.env, HOME: path.join(folder.root, 'u'), PATH: `${path.join(folder.root, 'bin')}:${process.env.PATH}`,
    STANDIN_LOG: path.join(folder.root, 'turns.jsonl'), STANDIN_MODE: mode, STANDIN_REPORTER: reporter, STANDIN_RUN_WORKTREE: worktree,
  };
  // Tests started inside tmux must not open splits there, nor depend on that pane still being open.
  delete env.TMUX;
  delete env.TMUX_PANE;
  const lines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const printed = [];
  const opened = [];
  return {
    folder, main, worktree, home, env, printed,
    turns: () => lines(env.STANDIN_LOG),
    refusals: () => lines(`${env.STANDIN_LOG}.refusals`).filter(Boolean),
    rows(table) {
      const db = openDatabase(path.join(home, 'crew.db'));
      try {
        return readRows(db, table);
      } finally {
        db.close();
      }
    },
    read: name => readFileSync(path.join(worktree, name), 'utf8'),
    /** Runs `script` in the stand-in's shell before each of its turns. Returns what ends that. */
    beforeTurns(script) {
      const cli = path.join(folder.root, 'bin', 'claude');
      const real = readFileSync(cli, 'utf8');
      writeFileSync(cli, `#!/bin/sh\n${script}\n${real.split('\n')[1]}\n`);
      return () => writeFileSync(cli, real);
    },
    run: (args = ['--brief', 'brief.md', '--profile', 'standard'], cwd = worktree) =>
      spawnSync(process.execPath, [BIN, 'run', ...args], { cwd, env, encoding: 'utf8', timeout: 100_000 }),
    /** The agent listed first starts, unless the test gives another `random`. */
    async crew(more = {}) {
      const crew = await openCrew({ worktree, home, profileName: 'standard', env, print: line => printed.push(line), random: () => 0, ...more });
      opened.push(crew);
      return crew;
    },
    async remove() {
      for (const crew of opened.splice(0)) await crew.close();
      folder.remove();
    },
  };
}
