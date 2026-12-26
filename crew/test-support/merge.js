// A run worktree, one member's worktree and a board over them, for tests of merging. Names are invented.
import { validateProjectConfig } from '../src/config.js';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readUnits } from '../src/board/units.js';
import { createMerge } from '../src/merge.js';
import { commitSnapshot } from '../src/snapshot.js';
import { planned } from './board.js';
import { profile } from './profile.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from './repo.js';

export const PLAN = '## Phase 1: Login\n- [ ] Add the form\n- [ ] Check the password\n  with a hash\n\n## Phase 2: Logout\n- [ ] Add the button\n';
const BRIEF = 'Read docs/todo.md and build its next phase.\n';

export async function mergeRun({ inWorkflow = () => false, paired = false, changed, pieces = [planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])], planIgnored = false, checks = ['test ! -f src/form/broken'], sharedPaths = ['package.json'] } = {}) {
  const folder = temporaryFolder();
  const home = path.join(folder.root, 'crew');
  const main = repository(folder.root, { 'README.md': 'app\n', '.gitignore': 'notes/\n', ...(planIgnored ? {} : { 'docs/todo.md': PLAN }) });
  const worktree = linkedWorktree(main);
  const planFile = planIgnored ? 'notes/plan.md' : 'docs/todo.md';
  const brief = planIgnored ? 'Read notes/plan.md and build.\n' : BRIEF;
  if (planIgnored) writeFiles(worktree, { 'notes/plan.md': PLAN });
  // Work the owner has not committed yet, which the first integration commit holds.
  writeFiles(worktree, { 'started.txt': 'by the owner\n' });
  const { tree, commit } = await commitSnapshot(worktree, 'crew: start');
  const db = openDatabase(path.join(home, 'crew.db'));
  const board = createBoard({ db, home, paired });
  const runId = board.createRun({
    runWorktree: worktree, gitDir: path.join(main, '.git'), profile: profile(),
    projectConfig: validateProjectConfig({ version: 1, checks: { piece: checks, ...(changed === undefined ? {} : { changed }) }, sharedPaths }), tree, commit,
  });
  const ref = `refs/codedeck-crew/${runId.slice(0, 8)}/integration`;
  git(worktree, 'update-ref', ref, commit);
  board.startRound(runId, { brief, found: readUnits({ brief, worktree }) });
  const memberFolder = path.join(folder.root, 'm1');
  git(worktree, 'worktree', 'add', '-q', '--detach', memberFolder, commit);
  const { id } = board.addMember(runId, { config: profile().members[0], worktree: memberFolder });
  const who = { runId, memberId: id };
  board.claim(who, { id: 'P0' });
  board.planAdd(who, { scope: 'phase', reason: 'as planned', pieces });
  const environments = [];
  const services = { env: async (cwd, options) => { environments.push({ cwd, options }); return { FROM_SERVICES: 'yes' }; } };
  const merge = createMerge({ board, runId, home, services, inWorkflow });
  return {
    folder, home, main, worktree, member: memberFolder, db, board, runId, who, merge, ref, planFile, tree, commit, environments,
    /** Claims a piece, writes its files and commits them in the member's worktree. */
    build(piece, files) {
      board.claim(who, { id: piece });
      writeFiles(memberFolder, files);
      git(memberFolder, 'add', '-A');
      git(memberFolder, 'commit', '-q', '--no-verify', '-m', piece);
    },
    finish: (summary = 'built') => merge.finish(who, { summary }),
    integration: () => git(worktree, 'rev-parse', ref),
    run: () => board.read(runId).run,
    piece: id => board.read(runId).pieces.find(one => one.id === id),
    owner(name, content) { writeFileSync(path.join(worktree, name), content); },
    close() { db.close(); folder.remove(); },
  };
}
