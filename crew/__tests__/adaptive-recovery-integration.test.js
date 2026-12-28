/** A09 and A10 over the real crew: board, socket, worktrees, merge queue, `crew` and the owner's answer. */
import { afterEach, describe, expect, it } from 'vitest';
import { project } from '../test-support/project.js';
import { writeFiles } from '../test-support/repo.js';
import { ALIAS, CASES, link, recoveryLine, recoveryProject, RULE } from '../test-support/recovery.js';

const operation = n => `00000000-0000-4000-8000-0000000000${n}`;
const BLOCKED = /^Repair blocked/;
let at;
afterEach(async () => { await at?.remove(); at = undefined; });

/** Original owner, the same owner with another diagnosis, one fresh specialist, one owner question. */
async function escalated(crew) {
  const result = await at.start(crew);
  expect(result, result.output()).toMatchObject({ status: 'needs_input' });
  expect(result.questions).toHaveLength(1);
  expect(result.questions[0].question).toMatch(BLOCKED);
  return result;
}

describe('A09: one defect that comes back', () => {
  it('goes to its owner, the owner again, one fresh specialist and then the owner’s question', async () => {
    at = recoveryProject({ script: { lose: true, split: true } });
    let crew = await at.open();
    await escalated(crew);

    expect(at.stages()).toEqual(['repair', 'redesign', 'specialist']);
    const [first, second, third] = at.records('repair_attempt').map(row => row.body);
    expect([first.assignee, second.assignee]).toEqual(['m1', 'm1']);
    expect(third.assignee).not.toBe('m1');
    expect(new Set(at.records().filter(row => row.kind !== 'recovery_scope').map(row => row.subject))).toEqual(new Set(['R1']));
    // The lost turn charged nothing, and every evidence counted once.
    const outcomes = at.records('repair_outcome').map(row => row.body);
    expect(outcomes.map(one => one.n)).toEqual([1, 2, 3]);
    expect(new Set(outcomes.map(one => one.evidence)).size).toBe(3);
    expect(at.records('repair_hold').map(row => row.body)).toMatchObject([{ generation: 1, attempts: 3 }]);
    expect(new Set(at.records('repair_example').map(row => row.body.name))).toEqual(new Set(CASES.map(one => one.name)));

    const tries = at.tries();
    expect(tries.map(one => one.member)).toEqual([first.assignee, second.assignee, third.assignee]);
    // The approach that failed before is refused; a changed one is taken.
    expect(tries[1].sameApproach).toMatch(/approach/i);
    expect(tries[1].diagnosis).toBeNull();
    // A callback sent again, and the finish of an attempt that is over, are refused.
    for (const one of tries) {
      expect(one.again).not.toBeNull();
      expect(one.lateFinish).not.toBeNull();
    }
    // The specialist neither reports nor closes its own rule.
    expect(at.reporterTurns()).toBe(0);
    expect(at.records('repair_outcome').filter(row => row.body.result === 'verified')).toEqual([]);

    // A bare acceptance does not answer it, and a restart keeps the hold.
    const turns = at.turnCount();
    crew.post({ type: 'answer', text: 'proceed with your recommendations' });
    expect(await at.advance(crew)).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(BLOCKED) }] });
    await crew.close();
    crew = await at.open();
    expect(await at.advance(crew)).toMatchObject({ status: 'needs_input' });
    expect([at.turnCount(), at.stages().length]).toEqual([turns, 3]);

    // Resumed under another name, with other wording: the same chain, nothing to start again.
    const line = recoveryLine({ attempt: 2 });
    line.rules[0] = { ...line.rules[0], key: ALIAS, checkIds: ['T1'], cases: [...line.rules[0].cases].reverse() };
    const resumed = await at.start(crew, { note: 'The same publish fails again, now seen from the draft screen.', line });
    expect(resumed, resumed.output()).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(BLOCKED) }] });
    expect(at.stages()).toEqual(['repair', 'redesign', 'specialist']);
    expect(at.records('repair_link').map(row => row.body)).toContainEqual({ type: 'alias', value: ALIAS });
    expect(new Set(at.records('repair_chain').map(row => row.subject))).toEqual(new Set(['R1']));
  }, 120_000);

  it('gives the owner’s answer one attempt, once, and asks again when that fails', async () => {
    at = recoveryProject();
    const crew = await at.open();
    await escalated(crew);

    const replies = await Promise.all([at.answer(operation(11)), at.answer(operation(11)), at.answer(operation(12), 'Do something else.')]);
    expect(replies.map(reply => reply.state).sort()).toEqual(['applied', 'conflict', 'replayed']);
    const result = await at.advance(crew);
    expect(result, result.output()).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(BLOCKED) }] });
    expect(at.stages()).toEqual(['repair', 'redesign', 'specialist', 'owner']);
    expect(at.records('repair_answer')).toHaveLength(1);
    expect(at.records('repair_hold').at(-1).body).toMatchObject({ generation: 2, reason: 'owner_attempt_failed', attempts: 4 });

    // The answer to the hold that is gone changes nothing.
    const [old] = at.records('repair_answer');
    const { recoveryAnswer } = await import('../src/recovery-answer.js');
    expect(await recoveryAnswer(at.home, {
      workflowRunId: link.workflowRunId, crewRunId: old.crewRunId, questionId: old.body.questionId, generation: 1,
      operationId: operation(13), answer: 'Late.',
    })).toMatchObject({ state: 'conflict' });
    expect(await at.advance(crew)).toMatchObject({ status: 'needs_input' });
    expect(at.stages()).toHaveLength(4);
  }, 120_000);

  it('charges one attempt for an internal repair and a Verify finding of the same failure', async () => {
    at = recoveryProject({ script: { succeed: [1, 2] }, reporter: 'recovery' });
    const crew = await at.open();
    const result = await at.start(crew);
    expect(result, result.output()).toMatchObject({ status: 'complete' });
    expect(at.stages()).toEqual(['repair', 'redesign']);
    const failed = at.records('repair_outcome').filter(row => row.body.result === 'failed');
    expect(failed.map(row => row.body)).toMatchObject([{ n: 1, evidence: expect.stringMatching(/^crew:\d+:P\d+$/) }]);
    expect(new Set(at.records('repair_chain').map(row => row.subject))).toEqual(new Set(['R1']));
    expect(at.records('repair_hold')).toEqual([]);
  }, 120_000);
});

describe('A10: only the blocked work waits', () => {
  it('merges C while A waits, starts B after A and reports only then', async () => {
    at = recoveryProject({ script: { succeed: [4] } });
    let crew = await at.open();
    await escalated(crew);

    const [a, b, c] = ['Piece a', 'Piece b', 'Piece c'].map(at.pieceBy);
    expect([a.status, b.status, c.status]).toEqual(['open', 'open', 'merged']);
    expect(c.merged_commit).not.toBeNull();
    expect(at.eventId('claim', b.id)).toBeUndefined();
    const builtC = at.rows('turns').filter(turn => turn.member_id === c.created_by);
    expect(builtC.every(turn => turn.ended_at !== null && turn.input_tokens !== null)).toBe(true);
    expect(at.records('recovery_scope').at(-1).body).toEqual({
      ready: 0, held: 2, holds: [{ ruleId: 'R1', pieces: [a.id], dependants: [b.id], free: [] }],
    });
    expect([at.reporterTurns(), at.rows('crew_runs')[0].status]).toEqual([0, 'asking']);

    // Only held work is left: no turn, also from a crew started again with none running.
    const turns = at.turnCount();
    await crew.close();
    crew = await at.open();
    expect(await at.advance(crew)).toMatchObject({ status: 'needs_input' });
    expect(at.turnCount()).toBe(turns);

    expect(await at.answer(operation(21))).toMatchObject({ state: 'applied' });
    expect(await at.answer(operation(21))).toMatchObject({ state: 'replayed' });
    const result = await at.advance(crew);
    expect(result, result.output()).toMatchObject({ status: 'complete' });
    expect(at.stages()).toEqual(['repair', 'redesign', 'specialist', 'owner']);
    expect(at.eventId('claim', b.id)).toBeGreaterThan(at.eventId('merged', a.id));
    expect(at.pieceBy('Piece b').status).toBe('merged');
    expect(at.reporterTurns()).toBeGreaterThan(0);
  }, 120_000);

  it('waits for a place before the specialist, and a grant adds the place only', async () => {
    at = recoveryProject({ limits: { active: 1, total: 1 } });
    const crew = await at.open();
    const result = await at.start(crew);
    expect(result, result.output()).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(/^The limit of .*members/) }] });
    expect(at.stages()).toEqual(['repair', 'redesign']);
    expect(at.records('repair_pending').map(row => row.body)).toMatchObject([{ stage: 'specialist', shortfall: 'total' }]);
    expect(at.pieceBy('Piece c').status).toBe('merged');

    crew.post({ type: 'answer', text: 'yes' });
    const after = await at.advance(crew);
    expect(after, after.output()).toMatchObject({ status: 'needs_input', questions: [{ question: expect.stringMatching(BLOCKED) }] });
    expect(at.stages()).toEqual(['repair', 'redesign', 'specialist']);
    expect(at.records('repair_hold')).toHaveLength(1);
  }, 120_000);
});

describe('rounds that are not adaptive', () => {
  it.each([['fixed', false], ['paired', true]])('keep their own rules in a %s round: the line starts no ledger', async (_name, autoChecks) => {
    at = project({ mode: 'recovery-off', count: autoChecks ? 2 : 1 });
    // A paired crew finds its checks in the repository.
    writeFiles(at.worktree, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
    // A workflow's brief: a finish names the focused test it ran.
    at.env.STANDIN_FOCUSED = '1';
    const crew = await at.crew({ autoChecks });
    crew.post({ type: 'brief', brief: `${at.read('brief.md')}REPAIR_RECOVERY ${JSON.stringify(recoveryLine())}\n`, link });
    const result = await crew.advance(AbortSignal.timeout(60_000)).catch(error => ({ error: error.message }));
    expect(at.rows('events').filter(event => /^(repair_(chain|attempt|hold|pending)|recovery_scope)$/.test(event.kind))).toEqual([]);
    expect(at.rows('questions').filter(one => BLOCKED.test(one.question))).toEqual([]);
    expect(result, at.printed.join('\n')).toEqual({ status: 'complete' });
  }, 120_000);
});
