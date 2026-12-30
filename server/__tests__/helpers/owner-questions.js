/** A stored run that protects its owner's decisions, over a real SQLite file, with invented content. */
import { createHash, randomUUID } from 'node:crypto';
import { DECISIONS_POLICY, obligationsFile } from '../../../shared/adaptive-workflow.mjs';
import { createCommittedRuleReader, createOwnerDecisions } from '../../pipelines/owner-decisions.js';
import { readQuestions } from '../../pipelines/run-notes.js';

export const AT = '2026-12-28T08:00:00.000Z';
const agent = name => ({ id: randomUUID(), name, launchCommand: name, resetCommand: '/clear' });
const node = (name, role, repeat, extra = {}) => ({ kind: 'node', name, role, askOwner: false, readOnly: false, approval: false, prompt: `${name} the change`, repeat, agent: agent(name.toLowerCase()), ...extra });
const step = { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 };

export function createProtectedRun(runStore, { verify = false, agentsDecide = true, decisions = DECISIONS_POLICY, intent = 'deliver', dir = '/srv/trees/app', baseCommit = 'a'.repeat(40), over = {} } = {}) {
  const obligations = ['R1', 'R2', 'R3', 'R4'].map((id, index) => ({ id, source: { path: 'request', digest: 'a'.repeat(64), line: index + 1, section: null }, occurrence: 1, text: `Item ${id}`, phase: null }));
  const workflowId = randomUUID();
  return runStore.create({
    requestId: `req-${randomUUID()}`, workflowId, project: 'Example', host: 'local', input: 'Tidy the example', status: 'pending', stopReason: null, currentStepIndex: verify ? 1 : 0, error: null,
    definition: {
      workflowId, workflowName: 'Adaptive', workflowRevision: 1, agentsDecide, progressFile: null, notesDir: '.codedeck/runs/abcdef12', inputMode: 'descriptive', team: null, closureCapability: 'delivery-v1',
      steps: [node('Develop', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'loop_back', toStepIndex: 0, max: 3 }, { testCapability: 'test-v1' })],
      adaptive: {
        policy: 'adaptive-v1', intent, obligations,
        obligationsDigest: createHash('sha256').update(obligationsFile({ intent, progressFile: null, obligations, ...(decisions && { decisions }) })).digest('hex'),
        profile: { name: 'builders', revision: 'b'.repeat(64), limits: { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null } },
        ...(decisions && { decisions }),
      },
    },
    steps: [{ ...step, ...(verify && { status: 'complete', attempt: 1 }) }, { ...step }],
    homePath: dir, worktreePath: dir, worktreeBranch: 'feature/example', baseCommit, worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, attachments: [], finishedAt: null,
    qualitySnapshot: { digest: 'c'.repeat(64), body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
    objective: { version: 'objective-v1', continuesRunId: null }, ...over,
  });
}

export const owned = (over = {}) => ({
  kind: 'behaviour', prompt: 'Keep or remove the folder after a merge?', recommendation: 'Keep it', options: ['Keep it', 'Remove it'],
  targets: ['R2'], dependants: ['R3'], evidence: ['No document names a period'], basis: null, ...over,
});
export const technical = (over = {}) => owned({
  kind: 'technical', prompt: 'Array or map for the lookup?', recommendation: 'A map', options: [], targets: ['R1'], dependants: [], evidence: [],
  basis: { type: 'reversible', undo: 'Change one private function' }, ...over,
});

/** The lines a terminal shows for these questions; each has its `id`. */
export const listLines = questions => questions.flatMap(({ id, prompt, options, recommendation }, index) => [
  `${index + 1}. [${id}] ${prompt}`, ...options.map((option, at) => `   ${'abcdef'[at]}) ${option}`), `   Recommended: ${recommendation ?? 'none'}`]);

/** The program of the members as the host sees it: rows it pages, and answers it takes once. */
export function fakeBoard() {
  const boardId = randomUUID();
  const rows = [];
  const operations = new Map();
  const self = {
    boardId, rows, online: true, loseReply: false, effects: [],
    add(workflowRunId, kind, subject, body, actor = 'm1') {
      rows.push({ seq: rows.length + 1, at: AT, kind, subject, actor, boardId, workflowRunId, stepIndex: 0, attempt: 1, round: 1, body });
    },
    ask: (runId, id, question, generation = 1) => self.add(runId, 'owner_question', id, { generation, ...question }),
    recovery: async ({ workflowRunId, afterSeq, size }) => {
      const later = rows.filter(row => row.workflowRunId === workflowRunId && row.seq > afterSeq);
      const data = later.slice(0, size);
      return { asOf: AT, afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > data.length, data };
    },
    recoveryAnswer: async ({ workflowRunId, questionId, generation, operationId, answer, action, questionSeq }) => {
      if (!self.online) return { state: 'offline', reason: 'no program is running' };
      if (operations.has(operationId)) return operations.get(operationId) === `${questionId}:${answer}` ? { state: 'replayed', reason: null } : { state: 'conflict', reason: 'other values' };
      const asked = rows.findLast(row => row.kind === 'owner_question' && row.subject === questionId);
      if (asked?.body.generation !== generation) return { state: 'conflict', reason: 'an older version' };
      if (asked.seq !== questionSeq) return { state: 'conflict', reason: 'the question revision changed' };
      operations.set(operationId, `${questionId}:${answer}`);
      self.effects.push([questionId, answer]);
      self.add(workflowRunId, 'owner_answer', questionId, { generation, operationId, action, answer, via: 'host' }, 'owner');
      if (self.loseReply) { self.loseReply = false; throw new Error('the reply was lost'); }
      return { state: 'applied', reason: null };
    },
  };
  return self;
}

/** The reader of a run's questions as server/index.js puts it together, over the local disk and Git. */
export const localOwnerDecisions = ({ runStore, execFile, boardQuestions = async () => [] }) => createOwnerDecisions({
  journal: runStore.quality.objectives, boardQuestions, readRule: createCommittedRuleReader({ execFileOn: () => execFile }),
  readDeclarations: (run, stepIndex) => readQuestions({ worktreePath: run.worktreePath, definition: run.definition, stepIndex }),
});
