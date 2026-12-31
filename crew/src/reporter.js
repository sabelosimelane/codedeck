/**
 * What the reporter may do (Spec §12): report, and add a piece for what is missing. It may change
 * the plan file and files Git ignores, and nothing else, which is checked at both.
 */
import { requireProductPremise } from './board/repair-proof.js';
import { Refused } from './board/errors.js';
import { gitOutput } from './git.js';
import { demand, isObject, text } from './guard.js';
import { snapshotTree } from './snapshot.js';

const REPORTER = 'reporter';
export const MOST_REOPENINGS = 2;

export function createReporting({ board, runId }) {
  demand(isObject(board), 'createReporting: board must be a board');
  text(runId, 'createReporting: runId');
  const run = () => board.read(runId).run;
  let session = null;

  async function look(worktree) {
    const [tree, head] = await Promise.all([snapshotTree(worktree), gitOutput(worktree, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])]);
    return { tree, head };
  }

  async function demandUnchanged() {
    const { run_worktree: worktree, phase_source: plan } = run();
    const now = await look(worktree);
    if (now.head !== session.before.head) throw new Refused('the reporter moved HEAD or the branch of the run worktree: put it back where it was');
    if (now.tree === session.before.tree) return;
    const changed = (await gitOutput(worktree, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', session.before.tree, now.tree]))
      .split('\0').filter(file => file && file !== plan);
    if (changed.length > 0) throw new Refused(`the reporter may change only the plan file and files Git ignores. Undo your changes to: ${changed.join(', ')}`);
  }

  const demandSession = () => {
    if (!session || run().status !== 'reporting') throw new Refused('the reporter is not at work now');
  };

  return {
    /** Before the reporter's first turn: what the run worktree holds now is what it started from. */
    async begin() {
      session = { before: await look(run().run_worktree), result: null, added: false };
    },
    get result() { return session?.result ?? null; },
    get added() { return session?.added ?? false; },
    end() { session = null; },

    async report(who, { status, summary }) {
      if (who.memberId !== REPORTER) throw new Refused('only the reporter reports: finish your piece with `crew finish`');
      demandSession();
      if (session.added) throw new Refused('you added a piece: end your turn, and report after it is built');
      await demandUnchanged();
      const open = board.read(runId).questions.length;
      if (status === 'needs_input' && open === 0) throw new Refused('there is no question for the owner: put it with `crew ask-owner` first');
      if (status !== 'needs_input' && open > 0) throw new Refused('a question for the owner is open: report needs_input');
      session.result = { status, summary };
      board.record(runId, 'report', status, summary);
      return { reported: status };
    },

    async pieceAdd(who, piece) {
      if (who.memberId !== REPORTER) return board.pieceAdd(who, piece);
      demandSession();
      await demandUnchanged();
      if (!session.added && run().reopened >= MOST_REOPENINGS) {
        if (board.read(runId).questions.length === 0) {
          board.ask(runId, {
            question: `The work of this round was reopened twice, and the reporter still finds something missing: ${piece.title}. ${piece.goal}`,
            recommended: 'Build it in this round.',
          });
        }
        throw new Refused('this round was reopened twice already: the owner is asked. End with `crew report --status needs_input`');
      }
      requireProductPremise(piece);
      const added = board.pieceAdd(who, piece);
      if (!session.added) {
        session.added = true;
        board.setRun(runId, { reopened: run().reopened + 1 });
        board.record(runId, 'reopened', String(run().reopened));
      }
      return added;
    },
  };
}
