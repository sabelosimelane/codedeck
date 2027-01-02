/** The reporter (Spec §12): the note, what it may change, reopening, a missing report, a correction. */
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../test-support/repo.js';
import { createCrewDriver } from '../src/driver.js';
import { BRIEF, project, TWO_PHASES } from '../test-support/project.js';

let at;
afterEach(async () => at?.remove());
const NOTE = '.codedeck/runs/0a1b2c3d/00-build.md';
const WITH_NOTE = `${BRIEF}Write your note to ${NOTE}.\n`;
const reporterTurns = () => at.turns().filter(turn => turn.member === 'reporter');
const sessionOf = turn => turn.argv[turn.argv.findIndex(arg => arg === '--session-id' || arg === '--resume') + 1];
const brief = async (crew, text = WITH_NOTE) => {
  crew.post({ type: 'brief', brief: text });
  return crew.advance();
};

describe('the reporter', () => {
  it('inherits workflow exclusions across builder and reporter retries and clears them on the next standalone brief', async () => {
    at = project({ mode: 'two-turns', reporter: 'silent-once', plan: TWO_PHASES });
    at.env.STANDIN_FOCUSED = '1';
    const crew = await at.crew();
    const reports = [];
    const driver = createCrewDriver(crew, { report: status => reports.push(status), ask: questions => reports.push(questions) });
    driver.brief({ brief: 'CodeDeck workflow attempt: run-01000000-0000-4000-8000-000000000002-0-1\n'
      + 'CodeDeck workflow plugins off: ["remember@claude-plugins-official"]\n' + WITH_NOTE });
    await driver.settled();
    expect(reports).toEqual(['continue']);
    const first = at.turns();
    for (const member of ['m1', 'reporter']) {
      const turns = first.filter(turn => turn.member === member);
      expect(turns[0].argv).toContain('--session-id');
      expect(turns[1].argv).toContain('--resume');
    }
    for (const { argv, prompt } of first) {
      expect(argv).toContain('--settings');
      expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toEqual({ enabledPlugins: { 'remember@claude-plugins-official': false } });
      expect(prompt).not.toMatch(/CodeDeck workflow plugins off|remember@claude/);
    }
    driver.brief({ brief: WITH_NOTE });
    await driver.settled();
    expect(reports).toEqual(['continue', 'complete']);
    const next = at.turns().slice(first.length);
    expect(next.map(t => t.member)).toContain('reporter');
    for (const { argv } of next) expect(argv).not.toContain('--settings');
  }, 120_000);

  it('refuses unlinked or malformed plugin exclusions before starting any turn', async () => {
    at = project();
    const crew = await at.crew();
    const link = { workflowRunId: '01000000-0000-4000-8000-000000000002', stepIndex: 0, attempt: 1 };
    const input = { type: 'brief', brief: WITH_NOTE };
    expect(() => crew.post({ ...input, agentPluginsOff: [] })).toThrow(/plugin/i);
    expect(() => crew.post({ ...input, link, agentPluginsOff: null })).toThrow(/plugin/i);
    expect(() => crew.post({ ...input, link, agentPluginsOff: ['bad'] })).toThrow(/plugin/i);
    expect(at.turns()).toEqual([]);
  });
  it('sees every file the round changed, new ones too, and none from before', async () => {
    at = project({ plan: TWO_PHASES });
    const crew = await at.crew();
    await brief(crew);
    await brief(crew);
    const [first, second] = reporterTurns().map(turn => turn.prompt.slice(turn.prompt.indexOf('## Diff summary')).split('\n\n')[0]);
    expect(first).toMatch(/src\/T1\/\S+ +\| +\d+/);
    expect(first).not.toContain('started.txt');
    expect(second).toMatch(/files? changed/);
    expect(second).not.toContain('src/T2/');
  }, 120_000);

  it('is a new session in the run worktree that gets the brief, the summaries, the checks and the notes, and writes the note', async () => {
    at = project({ plan: TWO_PHASES });
    const outcome = await brief(await at.crew());

    expect(outcome).toEqual({ status: 'continue' });
    const [turn, ...more] = reporterTurns();
    expect(more).toEqual([]);
    expect(turn.cwd).toBe(at.worktree);
    expect(turn.argv).toContain('--session-id');
    expect(turn.prompt).toContain(WITH_NOTE);
    expect(turn.prompt).toMatch(/P1[^\n]*built P1/);
    expect(turn.prompt).toMatch(/P2[^\n]*built P2/);
    expect(turn.prompt).toMatch(/`true`[^\n]*passed/);
    expect(turn.prompt).toMatch(/never (write|print)[^\n]*signal/i);
    expect(at.read(NOTE)).toContain('# Built by the crew, round 1');
    expect(at.rows('crew_runs')[0].status).toBe('reported');
    expect(at.rows('members').map(member => member.id).sort()).toEqual(['m1', 'reporter']);
  }, 120_000);

  it('is told the scope the split chose, and why, to hold it against the brief', async () => {
    at = project();
    await brief(await at.crew());
    const [turn] = reporterTurns();
    expect(turn.prompt).toMatch(/scope[^\n]*`phase`[^\n]*one piece a task/);
    expect(turn.prompt).toContain('T1: Add the form');
    expect(turn.prompt).toMatch(/scope does not fit the brief[^\n]*add a piece|add a piece[\s\S]*scope/i);
    expect(at.printed).toContainEqual(expect.stringMatching(/scope[^\n]*phase[^\n]*one piece a task/i));
  }, 120_000);

  it('may change the plan file and ignored files only: a report or a new piece over other changes is refused with the list', async () => {
    at = project({ reporter: 'meddle' });
    expect(await brief(await at.crew())).toEqual({ status: 'complete' });
    const [report, piece] = at.refusals();
    expect(report).toMatch(/meddled\.txt/);
    expect(piece).toMatch(/meddled\.txt/);
    expect(at.rows('pieces').filter(one => one.title === 'x')).toEqual([]);
  }, 120_000);

  it('cannot claim, finish, update or release, and may add to the plan file', async () => {
    at = project({ reporter: 'overreach' });
    const head = git(at.worktree, 'rev-parse', 'HEAD');
    expect(await brief(await at.crew())).toEqual({ status: 'complete' });
    expect(at.refusals()).toHaveLength(4);
    for (const refused of at.refusals()) expect(refused).toMatch(/reporter/);
    expect(at.read('docs/todo.md')).toContain('Session notes.');
    expect(git(at.worktree, 'rev-parse', 'HEAD')).toBe(head);
  }, 120_000);

  it('reopens the work by adding a piece, which members build before a new reporter looks again', async () => {
    at = project({ reporter: 'reopen' });
    expect(await brief(await at.crew())).toEqual({ status: 'complete' });
    expect(at.read('src/missing0/P3.txt')).toBe('P3\n');
    const { quality } = await import('../src/quality.js');
    const evidence = quality(at.home, { workflowRunId: null, crewRunId: at.rows('crew_runs')[0].id });
    expect(evidence.pieces[2]).toMatchObject({ originalIds: [], attribution: {
      classification: 'missing', checkId: 'T1', reason: 'The brief asks for it',
    } });
    const [first, second] = reporterTurns();
    expect(sessionOf(second)).not.toBe(sessionOf(first));
    expect(second.argv).toContain('--session-id');
    expect(at.rows('crew_runs')[0].reopened).toBe(1);
  }, 120_000);

  it('can reopen twice in a round; after that the owner is asked', async () => {
    at = project({ reporter: 'reopen-always' });
    const outcome = await brief(await at.crew());
    expect(outcome.status).toBe('needs_input');
    expect(outcome.questions).toEqual([expect.objectContaining({ question: expect.stringMatching(/twice[\s\S]*Missing part/) })]);
    expect(at.rows('pieces').filter(piece => piece.title === 'Missing part')).toHaveLength(2);
    expect(at.rows('crew_runs')[0]).toMatchObject({ reopened: 2, status: 'asking' });
  }, 120_000);

  it('gets one more turn when it ends without a report, and then the round has failed', async () => {
    at = project({ reporter: 'silent' });
    const crew = await at.crew();
    await expect(brief(crew)).rejects.toThrow(/reporter[^\n]*without a report/i);
    const [first, second, ...more] = reporterTurns();
    expect(more).toEqual([]);
    expect(second.argv.slice(-2)).toEqual(['--resume', sessionOf(first)]);
    expect(second.prompt).toMatch(/without a report/);
    expect(at.rows('crew_runs')[0].status).toBe('failed');
  }, 120_000);

  it('takes a correction in the same session, and reports again', async () => {
    at = project();
    const crew = await at.crew();
    expect(await brief(crew)).toEqual({ status: 'complete' });
    crew.post({ type: 'correction', text: 'Finish the required note, then submit again using the iteration identifier 1a2b3c4d-2.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    const [first, second, ...more] = reporterTurns();
    expect(more).toEqual([]);
    expect(second.argv.slice(-2)).toEqual(['--resume', sessionOf(first)]);
    expect(second.prompt).toContain('Finish the required note');
    expect(at.turns().filter(turn => turn.member === 'm1')).toHaveLength(1);
    expect(at.rows('crew_runs')[0]).toMatchObject({ status: 'reported', round: 1 });
  }, 120_000);
});

it('links a real reporter request through the CLI and hands changed file identities to the workflow', async () => {
  at = project({ reporter: 'reopen,linked' });
  at.env.STANDIN_FOCUSED = '1';
  const crew = await at.crew();
  const link = { workflowRunId: '01000000-0000-4000-8000-000000000002', stepIndex: 0, attempt: 2 };
  crew.post({ type: 'brief', brief: WITH_NOTE, link });
  expect(await crew.advance()).toEqual({ status: 'complete' });
  const [run] = at.rows('crew_runs');
  const [first, second] = reporterTurns();
  expect(first.prompt).toContain(run.id);
  expect(second.prompt).toMatch(/1 internal repair.*separately/);
  expect(second.prompt).toContain('P1');
  const { quality } = await import('../src/quality.js');
  const { pieces: data } = quality(at.home, { crewRunId: null, workflowRunId: link.workflowRunId });
  expect(data).toMatchObject([
    { pieceId: 'P1', internal: false, owner: { memberId: 'm1' } },
    { pieceId: 'P2', internal: false, owner: { memberId: 'm1' } },
    { pieceId: 'P3', internal: true, owner: { memberId: 'm1' }, requester: { memberId: 'reporter' }, originalIds: ['P1'] },
  ]);
  expect(data[2].paths).toContain('src/missing0/P3.txt');
  expect(data[2].proof).toMatchObject({ruleId:'delivery.content', cases:[{before:'fail'},{before:'fail'},{before:'pass'}]});
}, 120_000);
