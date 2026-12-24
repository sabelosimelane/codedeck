/** A new round after a report, and a new brief during a round (Spec §10.2). */
import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { createServices } from '../src/services/stack.js';
import { digestOf } from '../src/board/units.js';
import { git, writeFiles } from '../test-support/repo.js';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { BRIEF, project, TWO_PHASES } from '../test-support/project.js';

let at;
afterEach(async () => at?.remove());
const ownerNote = (runId, body) => {
  const db = openDatabase(path.join(at.home, 'crew.db'));
  try {
    createBoard({ db, home: at.home }).ownerNote(runId, { body });
  } finally {
    db.close();
  }
};
const send = async (crew, text = BRIEF) => {
  crew.post({ type: 'brief', brief: text });
  return crew.advance();
};

describe('a new round', () => {
  it('takes in outside changes first, starts new conversations, keeps the notes and counts the limits from the start', async () => {
    at = project({ plan: TWO_PHASES, reporter: 'reopen' });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    const [run] = at.rows('crew_runs');
    expect(run).toMatchObject({ round: 1, reopened: 1 });
    ownerNote(run.id, 'The form posts to /login');
    writeFiles(at.worktree, { 'owner.txt': 'added by the verify step\n' });
    const before = at.turns().length;

    expect(await send(crew)).toEqual({ status: 'complete' });

    const [next] = at.rows('crew_runs');
    // Round 2 reopened once of its own: the count is not carried over.
    expect(next).toMatchObject({ id: run.id, round: 2, reopened: 1, worked_ms: 0, status: 'reported', phase_heading: 'Phase 2: Logout' });
    expect(git(at.worktree, 'show', `${next.integration_commit}:owner.txt`)).toContain('verify step');
    const later = at.turns().slice(before);
    const member = later.find(turn => turn.member === 'm1');
    expect(member.argv).toContain('--session-id');
    expect(member.argv).not.toContain('--resume');
    expect(member.files).toContain('owner.txt');
    expect(member.cwd).toBe(at.turns()[0].cwd);
    expect(at.rows('notes').map(note => note.body)).toContain('The form posts to /login');
    expect(at.rows('pieces').filter(piece => piece.round === 1)).toHaveLength(4);
    expect(at.rows('turns').find(turn => turn.round === 2 && turn.member_id === 'm1').number).toBe(1);
  }, 120_000);

  it('goes on in a new program, with a new token for the member', async () => {
    at = project({ plan: TWO_PHASES });
    expect(at.run().status).toBe(3);
    const token = at.rows('members')[0].token_hash;
    const second = at.run();
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
    expect(at.rows('crew_runs')).toHaveLength(1);
    expect(at.rows('crew_runs')[0].round).toBe(2);
    expect(at.rows('members')[0].token_hash).not.toBe(token);
  }, 120_000);
});

describe('a round that stopped', () => {
  it('goes on after a pause, in the same round and conversation', async () => {
    at = project({ mode: 'sleep' });
    const crew = await at.crew();
    const stop = new AbortController();
    crew.post({ type: 'brief', brief: BRIEF });
    const paused = crew.advance(stop.signal);
    // The turn has started when the agent has run; it then sleeps.
    await new Promise(resolve => setTimeout(resolve, 3000));
    stop.abort();
    await expect(paused).rejects.toThrow(/interrupted/);
    expect(at.rows('crew_runs')[0].status).toBe('paused');

    at.env.STANDIN_MODE = 'build';
    expect(await send(crew, `${BRIEF}Go on.\n`)).toEqual({ status: 'complete' });
    expect(at.rows('crew_runs')[0]).toMatchObject({ round: 1, status: 'reported' });
  }, 120_000);

  it('is tried again with an answer when it failed before the run got to work', async () => {
    at = project();
    writeFiles(at.worktree, { 'crew.json': JSON.stringify({ version: 1, checks: { piece: ['true'] }, setup: ['test -f ../../../ready'] }) });
    const crew = await at.crew();
    await expect(send(crew)).rejects.toThrow(/setup/);
    writeFiles(at.home, { 'ready': 'yes' });
    crew.post({ type: 'answer', text: 'It is there now.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(at.rows('crew_runs').map(run => run.status)).toEqual(['finished', 'reported']);
  }, 120_000);
});

describe('a new brief during a round', () => {
  const changed = '## Phase 1: Login\n- [ ] Check the password\n- [ ] Lock after five failures\n';

  it('keeps the conversations and matches the units by digest', async () => {
    at = project({ mode: 'ask' });
    const crew = await at.crew();
    expect((await send(crew)).status).toBe('needs_input');
    writeFiles(at.worktree, { 'docs/todo.md': changed });

    expect(await send(crew, `${BRIEF}Also lock the account.\n`)).toMatchObject({ status: 'needs_input' });

    expect(at.rows('crew_runs')[0].round).toBe(1);
    const units = at.rows('units').map(unit => [unit.id, unit.text]).sort();
    expect(units).toEqual([['T2', 'Check the password'], ['T3', 'Lock after five failures']]);
    expect(at.rows('units').find(unit => unit.id === 'T2').digest).toBe(digestOf('Check the password'));
    const [first, second] = at.turns();
    expect(second.argv.slice(-2)).toEqual(['--resume', first.argv[first.argv.indexOf('--session-id') + 1]]);
    expect(second.prompt).toMatch(/brief (has )?changed/i);
    // The question of the old brief is closed.
    expect(at.rows('questions')[0].answer).toMatch(/new brief/);
  }, 120_000);

  it('keeps finished units, adds pieces for new ones, and leaves pieces whose units are gone', async () => {
    at = project();
    let turns = 0;
    const real = createServices({ home: at.home });
    let crew;
    // The new brief arrives between the first piece's merge and the end of the round.
    const services = {
      ...real,
      env: async (...args) => {
        turns += 1;
        if (turns === 2) {
          writeFiles(at.worktree, { 'docs/todo.md': '## Phase 1: Login\n- [ ] Add the form\n- [ ] Lock after five failures\n' });
          crew.post({ type: 'brief', brief: `${BRIEF}Changed.\n` });
        }
        return real.env(...args);
      },
    };
    at.env.STANDIN_MODE = 'stepwise';
    crew = await at.crew({ services });
    expect(await send(crew)).toEqual({ status: 'complete' });
    const pieces = at.rows('pieces').filter(piece => piece.kind === 'work');
    expect(pieces.map(piece => [piece.covers, piece.status])).toEqual([[['T1'], 'merged'], [['T2'], 'merged'], [['T3'], 'merged']]);
    expect(at.rows('units').map(unit => [unit.id, unit.done]).sort()).toEqual([['T1', 1], ['T3', 1]]);
    expect(at.read('docs/todo.md')).toContain('- [x] Lock after five failures');
  }, 120_000);
});
