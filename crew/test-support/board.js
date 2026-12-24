// A crew run on a board of its own, with invented names.
import { validateProjectConfig } from '../src/config.js';
import path from 'node:path';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readUnits } from '../src/board/units.js';
import { profile } from './profile.js';
import { temporaryFolder, writeFiles } from './repo.js';

export const BRIEF = 'Read docs/todo.md and build its next phase.\n';
export const PLAN = '## Phase 1: Login\n- [ ] Add the form\n- [ ] Check the password\n\n## Phase 2: Logout\n- [ ] Add the button\n';

export const planned = (key, covers, paths, depends_on = []) => ({ key, title: `Piece ${key}`, goal: `Build ${key}`, covers, paths, depends_on });

export function scriptedRun({ members = 2, plan = PLAN, sharedPaths = ['package.json'], limits = { active: 2, total: 3, minutes: 60 }, staffing = 'fixed', now } = {}) {
  const folder = temporaryFolder();
  const worktree = path.join(folder.root, 'fix');
  const home = path.join(folder.root, 'crew');
  writeFiles(worktree, { 'docs/todo.md': plan });
  const db = openDatabase(path.join(home, 'crew.db'));
  const board = createBoard({ db, home, now });
  const runId = board.createRun({
    runWorktree: worktree, gitDir: path.join(folder.root, 'main', '.git'), profile: profile({ staffing, limits: { ...profile().limits, ...limits } }), projectConfig: validateProjectConfig({ version: 1, checks: { piece: ['true'] }, sharedPaths }),
    tree: 'a'.repeat(40), commit: 'b'.repeat(40),
  });
  board.startRound(runId, { brief: BRIEF, found: readUnits({ brief: BRIEF, worktree }) });
  const joined = Array.from({ length: members }, (_, index) => board.addMember(runId, {
    config: { name: `builder-${index + 1}`, provider: 'claude', model: 'opus', effort: null, count: 1 },
    worktree: path.join(home, 'worktrees', `m${index + 1}`),
  }));
  const as = id => ({ runId, memberId: id });
  return {
    folder, home, db, board, runId, members: joined, as,
    /** m1 takes the split and adds these pieces. */
    split(pieces, { scope = 'phase' } = {}) {
      board.claim(as('m1'), { id: 'P0' });
      return board.planAdd(as('m1'), { scope, reason: 'the brief asks for this', pieces });
    },
    close() { db.close(); folder.remove(); },
  };
}

/** Every row of every table, to show that a refusal changed nothing. */
export const dump = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all()
  .map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]);
