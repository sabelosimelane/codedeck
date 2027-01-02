/**
 * The running crew over the recovery operations of the board. The board is the real one; only the
 * recovery operations are scripted here, so these cases are about what the crew does with them.
 * The ledger itself is tested on the board, and both together in the acceptance cases.
 */
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { roundBudget } from '../src/budget.js';
import { openDatabase } from '../src/board/db.js';
import { LIMIT_REACHED, placesQuestion, RECOVERY } from '../src/service-questions.js';
import { project } from '../test-support/project.js';
import { writeFiles } from '../test-support/repo.js';

const script = vi.hoisted(() => ({}));
vi.mock('../src/board/board.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    createBoard(options) {
      const board = actual.createBoard(options);
      if (script.real) return board;
      return {
        ...board,
        read(runId) {
          const state = board.read(runId);
          return {
            ...state,
            pieces: state.pieces.map(piece => (script.held?.(piece) ? { ...piece, held: true } : piece)),
            questions: state.questions.map(one => (one.question.startsWith('Repair blocked') ? { ...one, generation: 2 } : one)),
          };
        },
        reserveSpecialist(runId) {
          script.reserved += 1;
          return script.reserve?.(board, runId) ?? null;
        },
        observeScope(runId) {
          script.observed.push(runId);
        },
        recoveryAnswer(runId, given) {
          script.answers.push(given);
          board.answer(runId, { ids: [given.questionId], text: given.answer, note: `Owner: ${given.answer}` });
          return { state: 'applied', reason: null };
        },
      };
    },
  };
});
vi.mock('../src/service/server.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, createCrewServer: options => { script.owner = options.owner; return actual.createCrewServer(options); } };
});

const hash = text => createHash('sha256').update(text).digest('hex');
const FILE = '.codedeck/runs/1234abcd/obligations.json';
const WHY = `${RECOVERY}: R1 is still failing. How should it go on?`;
let at;
afterEach(async () => { await at?.remove(); at = null; });

async function setup({ mode = 'stepwise', texts = ['Refuse stale sessions'], adaptive = { intent: 'deliver' }, limits = {} } = {}) {
  Object.assign(script, { real: false, reserved: 0, observed: [], answers: [], held: null, reserve: null, owner: null });
  at = project({ staffing: 'self', mode, plan: '## Phase 1: Old\n- [x] Done\n', limits: { active: 1, total: 1, ...limits } });
  const contents = `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: texts.map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: hash(texts.join('\n')), line: index + 1, section: null },
  })) })}\n`;
  writeFiles(at.worktree, {
    [FILE]: contents,
    'brief.md': `Work on this request.\nOBLIGATIONS ${FILE} sha256=${hash(contents)}\n`,
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
  });
  const crew = await at.crew({ autoChecks: true, adaptive });
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  return crew;
}
/** The first look for a specialist also finds the rule held, and asks. */
const askOnce = (question = WHY) => (board, runId) => {
  if (script.reserved === 1) board.ask(runId, { question, recommended: 'Leave it blocked.' });
  return null;
};
const advance = crew => crew.advance(AbortSignal.timeout(20_000));
const works = () => at.rows('pieces').filter(piece => piece.kind === 'work');
const builderTurns = () => at.turns().filter(turn => turn.member !== 'reporter').length;

it('looks for a due specialist and records the scope each time round, in adaptive rounds only', async () => {
  const crew = await setup({ mode: 'adaptive' });
  await expect(advance(crew)).resolves.toEqual({ status: 'complete' });
  expect(script.reserved).toBeGreaterThan(0);
  expect(script.observed.length).toBeGreaterThan(0);
});

it('leaves a round that is not adaptive alone', async () => {
  const crew = await setup({ mode: 'build', adaptive: null, limits: { active: 2, total: 2 } });
  await advance(crew);
  expect(script.reserved).toBe(0);
  expect(script.observed).toEqual([]);
});

it('goes on with free work while a rule is held, and asks only when nothing else can run', async () => {
  const crew = await setup();
  script.reserve = askOnce();
  const result = await advance(crew);
  expect(result.status).toBe('needs_input');
  expect(result.questions.map(one => one.question)).toEqual([WHY]);
  expect(works().map(piece => piece.status)).toEqual(['merged']);
  expect(at.turns().some(turn => turn.member === 'reporter')).toBe(false);
});

it('gives no turn to held work', async () => {
  const crew = await setup();
  script.reserve = askOnce();
  script.held = piece => piece.kind === 'work';
  const result = await advance(crew);
  expect(result.status).toBe('needs_input');
  expect(builderTurns()).toBe(1);
});

it('does not take a bare acceptance as an answer, and applies a real one once', async () => {
  const crew = await setup();
  script.reserve = askOnce();
  await advance(crew);
  const turns = builderTurns();
  crew.post({ type: 'answer', text: 'Proceed with your recommendations.' });
  const again = await advance(crew);
  expect(again.questions.map(one => one.question)).toEqual([WHY]);
  expect(script.answers).toEqual([]);
  expect(builderTurns()).toBe(turns);
  crew.post({ type: 'answer', text: 'Refuse expired sessions outright.' });
  await expect(advance(crew)).resolves.toEqual({ status: 'complete' });
  expect(script.answers).toEqual([{ questionId: 'Q1', generation: 2, operationId: null, answer: 'Refuse expired sessions outright.', via: 'terminal' }]);
});

it('puts a recovery question alone', async () => {
  const crew = await setup();
  script.reserve = (board, runId) => {
    if (script.reserved === 1) {
      board.ask(runId, { question: 'Which ledger?', recommended: 'the current one' });
      board.ask(runId, { question: WHY, recommended: 'Leave it blocked.' });
    }
    return null;
  };
  const result = await advance(crew);
  expect(result.questions.map(one => one.question)).toEqual([WHY]);
});

it('does not give one question the answer another already had', async () => {
  const crew = await setup();
  const second = `${RECOVERY}: R2 is still failing. How should it go on?`;
  script.reserve = (board, runId) => {
    if (script.reserved === 1) {
      board.ask(runId, { question: WHY, recommended: 'Leave it blocked.' });
      board.ask(runId, { question: second, recommended: 'Leave it blocked.' });
    }
    return null;
  };
  await advance(crew);
  // The host applies the first answer over the socket, then sends the same text to the terminal.
  const [{ id: crewRunId }] = at.rows('crew_runs');
  await script.owner.recoveryAnswer({ workflowRunId: null, crewRunId, questionId: 'Q1', generation: 2, operationId: '22222222-2222-4222-8222-222222222222', answer: 'Refuse them.' });
  crew.post({ type: 'answer', text: 'Refuse them.' });
  const result = await advance(crew);
  expect(result.questions.map(one => one.question)).toEqual([second]);
  expect(script.answers.map(one => [one.questionId, one.via])).toEqual([['Q1', 'host']]);
});

it('refuses a host answer meant for another crew run', async () => {
  const crew = await setup();
  script.reserve = askOnce();
  await advance(crew);
  await expect(async () => script.owner.recoveryAnswer({
    workflowRunId: null, crewRunId: '33333333-3333-4333-8333-333333333333', questionId: 'Q1', generation: 2, operationId: '22222222-2222-4222-8222-222222222222', answer: 'x',
  })).rejects.toThrow(/another crew run/);
  expect(script.answers).toEqual([]);
});

it('asks for one more place before anything else when the members ceiling is in the way, and a yes grants it', async () => {
  const crew = await setup();
  script.reserve = (board, runId) => {
    const granted = board.answeredQuestions(runId).some(one => one.question === placesQuestion(1) && one.answer === 'yes');
    return granted ? null : { action: 'capacity', shortfall: 'total' };
  };
  const result = await advance(crew);
  expect(result.questions.map(one => one.question)).toEqual([placesQuestion(1)]);
  expect(at.rows('questions')).toHaveLength(1);
  expect(works().map(piece => piece.status)).toEqual(['merged']);
  crew.post({ type: 'answer', text: 'yes' });
  await expect(advance(crew)).resolves.toEqual({ status: 'complete' });
  const [run] = at.rows('crew_runs');
  const db = openDatabase(`${at.home}/crew.db`);
  try {
    const budget = roundBudget({
      db, runId: run.id, round: 1, limits: run.profile.limits, now: new Date(),
      answered: [{ asked_by: 'service', question: placesQuestion(1), answer: 'yes' }],
    });
    expect(budget.members).toEqual({ limit: run.profile.limits.total + 1 });
    expect(placesQuestion(1).startsWith(LIMIT_REACHED)).toBe(true);
  } finally {
    db.close();
  }
});

it('carries on at once when a specialist was reserved', async () => {
  const crew = await setup({ mode: 'adaptive' });
  script.reserve = () => (script.reserved === 1 ? { action: 'reserved' } : null);
  await expect(advance(crew)).resolves.toEqual({ status: 'complete' });
  expect(script.reserved).toBeGreaterThan(1);
});

it('asks, keeps the question and applies the answer once over the real ledger', async () => {
  const link = { workflowRunId: '44444444-4444-4444-8444-444444444444', stepIndex: 1, attempt: 2 };
  const recovery = JSON.stringify({
    version: 1, workflowRunId: link.workflowRunId, objectiveId: '55555555-5555-4555-8555-555555555555', stepIndex: 2, attempt: 1, verified: [],
    rules: [{
      key: 'session.fresh', checkIds: [], issueIds: [], risk: 'A stale session may publish',
      cases: [{ name: 'expired while reading', outcome: 'fail' }, { name: 'unchanged session', outcome: 'pass' }],
      prior: { episode: 1, used: 3, failed: [{ stage: 'specialist', approach: 'check inside the lock' }] },
    }],
  });
  const crew = await setup();
  script.real = true;
  // A round of a workflow finishes a piece only with its focused test named.
  at.env.STANDIN_FOCUSED = '1';
  await crew.close();
  const real = await at.crew({ autoChecks: true, adaptive: { intent: 'deliver' } });
  real.post({ type: 'brief', brief: `${at.read('brief.md')}REPAIR_RECOVERY ${recovery}\n`, link });
  const result = await advance(real);
  expect(result.status).toBe('needs_input');
  expect(result.questions).toHaveLength(1);
  expect(result.questions[0].question).toMatch(/^Repair blocked: R1 — session\.fresh/);
  expect(works().map(piece => piece.status)).toEqual(['merged']);
  real.post({ type: 'answer', text: 'Proceed with your recommendations.' });
  expect((await advance(real)).questions).toEqual(result.questions);
  expect(at.rows('events').filter(event => event.kind === 'repair_answer')).toEqual([]);
  real.post({ type: 'answer', text: 'Refuse expired sessions outright.' });
  await expect(advance(real)).resolves.toEqual({ status: 'complete' });
  const answers = at.rows('events').filter(event => event.kind === 'repair_answer').map(event => JSON.parse(event.detail));
  expect(answers).toEqual([expect.objectContaining({ generation: 1, operationId: null, via: 'terminal', answer: 'Refuse expired sessions outright.' })]);
});
