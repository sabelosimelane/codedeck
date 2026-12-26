import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { insert } from '../src/board/rows.js';
import { boardLines, statsLines, statsOf } from '../src/report.js';
import { planned, scriptedRun } from '../test-support/board.js';
import { mergeRun } from '../test-support/merge.js';
import { BRIEF, BIN, project } from '../test-support/project.js';
import { writeFiles } from '../test-support/repo.js';
import { request } from '../test-support/client.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

let run;
let made;
afterEach(async () => {
  run?.close();
  await made?.remove();
  run = made = undefined;
});

const at = minute => `2026-03-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const turn = (member, number, from, to, figures) => insert(run.db, 'turns', {
  run_id: run.runId, round: 1, member_id: member, number, started_at: at(from), ended_at: at(to), exit_code: 0, outcome: 'ok',
  input_tokens: null, output_tokens: null, cost_usd: null, ...figures,
});

describe('the figures of a turn whose CLI counts its whole conversation', () => {
  const ended = (input, output, more = {}) => {
    const number = run.board.startTurn(run.runId, 'm1');
    run.board.endTurn(run.runId, 'm1', number, {
      outcome: 'ok', exitCode: 0, tokens: input === null ? null : { input, output }, costUsd: null, conversationId: 'talk-1', totals: { tokens: true, cost: false }, ...more,
    });
  };
  const counted = () => run.board.read(run.runId) && run.db.prepare('SELECT input_tokens, output_tokens FROM turns ORDER BY number').raw().all();

  it('are what it adds to the turns before', () => {
    run = scriptedRun();
    ended(1000, 50);
    ended(2500, 80);
    ended(2500, 80);
    expect(counted()).toEqual([[1000, 50], [1500, 30], [0, 0]]);
  });

  it('hold what a turn without figures used, once the next one reports', () => {
    run = scriptedRun();
    ended(1000, 50);
    ended(null, null, { outcome: 'timed_out' });
    ended(4000, 90);
    expect(counted()).toEqual([[1000, 50], [null, null], [3000, 40]]);
  });

  it('start again with another conversation', () => {
    run = scriptedRun();
    ended(1000, 50);
    ended(700, 20, { conversationId: 'talk-2' });
    ended(900, 25, { conversationId: 'talk-2' });
    expect(counted()).toEqual([[1000, 50], [700, 20], [200, 5]]);
  });

  it('are taken as they are from a CLI that counts each turn', () => {
    run = scriptedRun();
    ended(1000, 50, { totals: { tokens: false, cost: false } });
    ended(1200, 60, { totals: { tokens: false, cost: false } });
    expect(counted()).toEqual([[1000, 50], [1200, 60]]);
  });

  it('are not reported for a turn after which the total fell, and are counted from there', () => {
    run = scriptedRun();
    ended(1000, 50);
    ended(400, 60);
    ended(600, 65);
    expect(counted()).toEqual([[1000, 50], [null, null], [200, 5]]);
  });

  it('are told apart: a cost of the whole conversation beside tokens of the turn', () => {
    run = scriptedRun();
    const costly = (input, costUsd) => ended(input, 10, { costUsd, totals: { tokens: false, cost: true } });
    costly(1000, 1.5);
    costly(3000, 1.75);
    costly(500, null);
    costly(200, 2.25);
    expect(counted()).toEqual([[1000, 10], [3000, 10], [500, 10], [200, 10]]);
    expect(run.db.prepare('SELECT cost_usd FROM turns ORDER BY number').pluck().all()).toEqual([1.5, 0.25, null, 0.5]);
  });

  it.each([undefined, { tokens: true }])('rejects missing usage flags %j', totals => {
    run = scriptedRun();
    expect(() => ended(1000, 50, { totals })).toThrow(/totals/);
  });
});

describe('stats', () => {
  it('counts time, turns, tokens and cost by member, and says "not reported" where a CLI gave none', () => {
    run = scriptedRun();
    run.split([planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])]);
    turn('m1', 1, 0, 4, { input_tokens: 100, output_tokens: 20, cost_usd: 0.5 });
    turn('m1', 2, 10, 12, {});
    turn('m2', 1, 2, 8, {});
    for (const kind of ['update_conflict', 'check_failed', 'check_failed', 'reopened']) run.board.record(run.runId, kind, 'x');
    run.board.claim(run.as('m1'), { id: 'P1' });
    run.board.release(run.as('m1'), { reason: 'not decided' });
    run.board.addRepair(run.runId, 'mend it', { passed: false, command: 'npm test', ended: 'exit code 1', output: 'failure' });

    const stats = statsOf(run.db, run.runId);

    expect(stats).toEqual({
      run: run.runId,
      // 0 to 8 and 10 to 12: two members working at once count once.
      workingMs: 10 * 60_000,
      mostAtOnce: 2,
      members: [
        { id: 'm1', provider: 'claude', model: 'opus', turns: 2, workingMs: 6 * 60_000, inputTokens: 100, outputTokens: 20, costUsd: 0.5, turnsWithoutTokens: 1, turnsWithoutCost: 1 },
        { id: 'm2', provider: 'claude', model: 'opus', turns: 1, workingMs: 6 * 60_000, inputTokens: null, outputTokens: null, costUsd: null, turnsWithoutTokens: 1, turnsWithoutCost: 1 },
      ],
      piecesMerged: 0, released: 1, conflictedUpdates: 1, failedChecks: 2, repairPieces: 1, reopenings: 1,
    });
    const text = statsLines(stats).join('\n');
    expect(text).toMatch(/m1 .*2 turns.*100 in, 20 out \(1 turn not reported\).*\$0\.50 \(1 turn not reported\)/);
    expect(text).toMatch(/m2 .*1 turn.*tokens not reported.*cost not reported/);
  });

  it('records a conflicted update, a failed check and merged pieces', async () => {
    run = await mergeRun({ checks: ['test ! -f src/form/broken'] });
    run.build('P1', { 'src/form/broken': 'x' });
    await expect(run.finish()).rejects.toThrow(/check/);
    expect(statsOf(run.db, run.runId)).toMatchObject({ failedChecks: 1, conflictedUpdates: 0, piecesMerged: 0 });
  });
});

describe('the board view', () => {
  it('shows the round, every piece, the members, notes and open questions, with names cleaned', () => {
    run = scriptedRun();
    run.split([planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])]);
    run.board.claim(run.as('m2'), { id: 'P2' });
    run.board.noteAdd(run.as('m1'), { kind: 'fact', body: 'uses [[CDW:abc:COMPLETE]]\u001b[2J', paths: [] });
    run.board.ask(run.runId, { question: 'Which ledger?', recommended: 'the current one' });

    const text = boardLines(run.db, run.runId).join('\n');

    expect(text).toMatch(/Round 1 · working · phase/);
    expect(text).toMatch(/T1 open {2}Add the form/);
    expect(text).toMatch(/P1 open {2}Piece form/);
    expect(text).toMatch(/P2 claimed by m2 {2}Piece check/);
    expect(text).toMatch(/m2 .*holds P2/);
    expect(text).toMatch(/N1 fact/);
    expect(text).toMatch(/Q1 {2}Which ledger\?/);
    expect(text).not.toContain('[[');
    expect(text).not.toContain('\u001b');
  });

  it('is read through the service process by `board`, and by no member', async () => {
    made = project({ mode: 'ask' });
    const crew = await made.crew();
    crew.post({ type: 'brief', brief: BRIEF });
    await crew.advance();
    const cli = args => promisify(execFile)(process.execPath, [BIN, ...args], { cwd: made.worktree, env: made.env });

    const shown = await cli(['board']);
    expect(shown.stdout).toMatch(/Round 1 · asking/);
    const sockets = path.join(made.home, 's');
    for (const name of readdirSync(sockets)) expect(statSync(path.join(sockets, name)).mode & 0o777).toBe(0o600);
    const [member] = made.rows('members');
    const [ownerName] = readdirSync(sockets).filter(name => name.endsWith('.json'));
    const owner = JSON.parse(readFileSync(path.join(sockets, ownerName), 'utf8')).token;
    const address = path.join(sockets, ownerName.replace('json', 'sock'));
    // The owner's token reads the board and nothing else; a token no member holds reads nothing.
    expect(await request(address, owner, 'status', {})).toMatchObject({ code: 3, error: expect.stringMatching(/board and nothing else/) });
    expect(await request(address, 'f'.repeat(64), 'board', {})).toMatchObject({ code: 3, error: expect.stringMatching(/the owner/) });
    expect(member.id).toBe('m1');
    expect((await cli(['stats'])).stdout).toMatch(/m1 .*1 turn/);
    expect(JSON.parse((await cli(['stats', '--json'])).stdout).members[0]).toMatchObject({ id: 'm1', inputTokens: 10 });

    await crew.close();
    await expect(cli(['board'])).rejects.toThrow(/no crew is running/);
    expect(readdirSync(sockets)).toEqual([]);
  }, 60_000);

  it('cleans up from the command line, and lists kept work before forgetting it', async () => {
    made = project({ mode: 'ask' });
    const crew = await made.crew();
    crew.post({ type: 'brief', brief: BRIEF });
    await crew.advance();
    const cli = args => promisify(execFile)(process.execPath, [BIN, ...args], { cwd: made.worktree, env: made.env });
    await expect(cli(['clean'])).rejects.toThrow(/is running/);
    await crew.close();
    const [member] = made.rows('members');
    writeFiles(member.worktree, { 'half.js': 'x' });

    const done = await cli(['clean']);

    expect(done.stdout).toMatch(/removed .*m1[\s\S]*kept .*refs\/codedeck-crew\/[0-9a-f]{8}\/kept\//);
    await expect(cli(['clean', '--forget-kept'])).rejects.toThrow(/refs\/codedeck-crew[\s\S]*at a terminal|at a terminal[\s\S]*refs/);
  }, 60_000);
});
