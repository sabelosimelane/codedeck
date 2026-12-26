// Merges the member's piece and kills this process, as hard as the system can, at the step named.
import path from 'node:path';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { createMerge } from '../src/merge.js';

const [home, runId, memberId, step, tested] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
const real = createBoard({ db: openDatabase(path.join(home, 'crew.db')), home });
const board = {
  ...real,
  // The ref has moved and nothing of it is recorded.
  merged: (...args) => (step === 'ref-moved' ? die() : real.merged(...args)),
  setRun(id, changes) {
    if (step === 'applied' && changes.last_applied_tree && !changes.integration_commit) die();
    if (step === 'outside-ref-moved' && changes.integration_commit) die();
    real.setRun(id, changes);
    if (step === 'applied-recorded' && changes.last_applied_tree && !changes.integration_commit) die();
  },
};
const merge = createMerge({
  inWorkflow: () => tested !== undefined, board, runId, home, services: { env: async () => ({}) },
  onEvent: line => { if (step === 'recorded' && line.includes(' merged')) die(); },
});
await merge.finish({ runId, memberId }, { summary: 'built', tested });
