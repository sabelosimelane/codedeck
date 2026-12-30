/**
 * Decides, for a run that protects its owner's decisions, what may happen to a request an agent made in
 * its terminal: answered for the owner, left with the owner, or refused because it names no declared
 * question. The questions of a step without a board are declared in its run notes and recorded here.
 */
import { DECISIONS_POLICY } from '../../shared/adaptive-workflow.mjs';
import { bindRequest, declarationErrors, isProtected } from '../../shared/owner-questions.mjs';
import { developmentNode } from './development-assignment.js';
import { questionsPath } from './run-notes.js';

const packed = text => text.replace(/\s+/g, '');
// The quoted rule has to stand at the line it is cited from; a document may have moved a little.
const ABOVE = 3;
const BELOW = 12;

export const protectsDecisions = run => run.purpose === 'work' && run.definition?.adaptive?.decisions === DECISIONS_POLICY;
const known = run => run.definition.adaptive.obligations.map(({ id }) => id);

/** Reads a document at the commit the run started from; null when it is not there. */
export function createCommittedRuleReader({ execFileOn }) {
  if (typeof execFileOn !== 'function') throw new TypeError('rule reader: execFileOn is required');
  return async (run, file) => {
    const commit = run.baseCommit;
    // Without a recorded commit nothing says what the document was before the run.
    if (typeof commit !== 'string' || !/^[a-f0-9]{40,64}$/.test(commit)) return null;
    try {
      const { stdout } = await execFileOn(run.host)('git', ['-C', run.worktreePath, 'show', `${commit}:${file}`], { maxBuffer: 4 * 1024 * 1024 });
      return stdout.toString();
    } catch (error) {
      console.warn(`[pipeline-run] a cited rule could not be read for run ${run.id}: ${error.code ?? 'unknown'}`);
      return null;
    }
  };
}

export function createOwnerDecisions({ journal, boardQuestions, readDeclarations, readRule }) {
  const required = (ok, name) => { if (!ok) throw new TypeError(`owner decisions: ${name} is required`); };
  required(typeof journal?.syncClarifications === 'function' && typeof journal.retireClarifications === 'function' && typeof journal.declared === 'function', 'journal');
  for (const [name, value] of Object.entries({ boardQuestions, readDeclarations, readRule })) required(typeof value === 'function', name);

  /** A documented rule counts only when it says so in the project as the run found it. */
  async function supported(run, { basis }) {
    if (basis?.type !== 'rule') return true;
    const text = await readRule(run, basis.path);
    if (text === null) return false;
    const lines = text.split('\n').slice(Math.max(0, basis.line - 1 - ABOVE), basis.line + BELOW);
    return packed(lines.join('\n')).includes(packed(basis.quote));
  }

  /** The open questions the step in this request can mean, each with the `id` it is shown with. */
  async function openFor(run, stepIndex) {
    if (developmentNode(run.definition.steps[stepIndex])) {
      const onBoard = await boardQuestions(run.id);
      if (onBoard.length > 0) return { problem: null, open: onBoard };
    }
    return declaredBy(run, stepIndex);
  }

  /** What the questions file of a step says now. `missing` when there is none. */
  async function declaredBy(run, stepIndex) {
    const { status, content } = await readDeclarations(run, stepIndex);
    const file = questionsPath(run.definition, stepIndex);
    if (status === 'missing') return { problem: `There is no ${file}`, open: [], missing: true };
    if (status !== 'present') return { problem: `${file} cannot be read`, open: [] };
    let value;
    try {
      value = JSON.parse(content);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { problem: `${file} is not JSON`, open: [] };
    }
    const errors = declarationErrors(value, known(run));
    if (errors.length > 0) return { problem: `${file}: ${errors.slice(0, 5).map(({ field, message }) => `${field}: ${message}`).join('; ')}`, open: [] };
    return { problem: null, open: value.questions, file: true };
  }

  /** Stores the questions a request shows, and closes those the file no longer declares as they were stored. */
  function record(run, stepIndex, shown, open) {
    const { attempt } = run.steps[stepIndex];
    if (shown.length > 0) journal.syncClarifications(run.id, { stepIndex, attempt, questions: shown.filter(isProtected) });
    journal.retireClarifications(run.id, { stepIndex, attempt, declared: open });
  }

  return {
    /**
     * Whether the stored answers of the step that waits can be typed now: `problem` says why not, `operations` are
     * the decisions the request takes. An answer is for the question as its step declares and shows it at this
     * moment: one that was withdrawn or changed since gets none. A file that cannot be read says nothing, so the
     * answers stay stored.
     */
    async delivery(run) {
      const stepIndex = run.currentStepIndex;
      const pending = () => new Map(journal.pendingDecisions(run.id).filter(one => one.boardId === run.id && one.stepIndex === stepIndex)
        .map(({ id, operationId }) => [id, operationId]));
      const refused = problem => ({ problem, operations: [] });
      if (pending().size === 0) return refused(null);
      const { problem, open, missing = false } = await declaredBy(run, stepIndex);
      if (missing) record(run, stepIndex, [], []);
      if (problem !== null) return refused(problem);
      if (run.inputRequest === null) return refused('The request lists no question');
      const bound = bindRequest(run.inputRequest, open);
      record(run, stepIndex, bound.questions, open);
      if (bound.problem !== null) return refused(bound.problem);
      const answered = pending();
      const decided = bound.questions.filter(isProtected);
      const changed = decided.find(({ id }) => !answered.has(id));
      return changed ? refused(`${changed.id} is not the question that was answered`) : { problem: null, operations: decided.map(({ id }) => answered.get(id)) };
    },
    /**
     * @returns {Promise<{ verdict: 'automatic'|'owner'|'refused', problem: string|null, questions: object[] }>}
     * `owner` also for a technical question whose rule is not where it says.
     */
    async review(run, stepIndex, request) {
      if (request === null) return { verdict: 'refused', problem: 'The request lists no question', questions: [] };
      const { problem, open, file } = await openFor(run, stepIndex);
      const bound = problem === null ? bindRequest(request, open) : { problem, automatic: false, questions: [] };
      if (bound.problem !== null) return { verdict: 'refused', problem: bound.problem, questions: [] };
      if (file) record(run, stepIndex, bound.questions, open);
      if (!bound.automatic) return { verdict: 'owner', problem: null, questions: bound.questions };
      for (const question of bound.questions) {
        if (question.kind === 'technical' && !await supported(run, question)) return { verdict: 'owner', problem: null, questions: bound.questions };
      }
      return { verdict: 'automatic', problem: null, questions: bound.questions };
    },
    /** How many protected questions wait for the owner or for the agent to take the answer. */
    async open(run) {
      await boardQuestions(run.id);
      return journal.clarifications(run.id).filter(({ state }) => state === 'open' || state === 'answered').length;
    },
  };
}
