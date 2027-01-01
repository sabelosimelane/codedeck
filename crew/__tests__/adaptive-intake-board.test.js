// The board side of a one-member adaptive round: its units, its plan and its finish. Names are invented.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { createBoard } from '../src/board/board.js';
import { readUnits } from '../src/board/units.js';
import { createMerge } from '../src/merge.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';
import { mergeRun } from '../test-support/merge.js';
import { git, temporaryFolder, writeFiles } from '../test-support/repo.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const FILE = '.codedeck/runs/ab12/obligations.json';
const obligation = (id, text, more = {}) => ({
  id, source: { path: 'request', digest: sha('request'), line: 1, section: null }, occurrence: 1, text, phase: null, ...more,
});
const REPORTS = [obligation('R1', 'Totals are wrong'), obligation('R2', 'Menu stays open'), obligation('R1-2', 'Totals are wrong', { occurrence: 2 })];
const fileOf = (more = {}) => `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: REPORTS, ...more })}\n`;
const lineOf = (content, name = FILE) => `Read the run notes. OBLIGATIONS ${name} sha256=${sha(content)} is what was asked. Go on.`;

describe('the units of an adaptive brief', () => {
  let folder;
  let root;
  beforeEach(() => {
    folder = temporaryFolder();
    root = path.join(folder.root, 'fix');
    writeFiles(root, { 'README.md': '# App\n' });
  });
  afterEach(() => folder.remove());
  const units = (content, { brief = lineOf(content), files = {} } = {}) => {
    writeFiles(root, { [FILE]: content, ...files });
    return readUnits({ brief, worktree: root, adaptive: true });
  };
  const PHASES = '## Phase 1: Login\n- [x] Add the form\n\n## Phase 2: Logout\n- [x] Add the route\n- [ ] Add the button\n\n## Phase 3: Reset\n- [ ] Add the mail\n';

  it('gives one unit per obligation in order, and keeps a report that was made twice', () => {
    const found = units(fileOf());
    expect(found).toMatchObject({ source: null, heading: null, later: [], intent: 'deliver' });
    expect(found.units).toEqual(['R1: Totals are wrong', 'R2: Menu stays open', 'R1-2: Totals are wrong']
      .map((text, index) => ({ id: `T${index + 1}`, text, line: null, digest: sha(text) })));
  });

  it('takes the first open phase of the progress file alone, whatever else the brief names', () => {
    const files = { 'docs/todos/shop.md': PHASES, 'docs/other.md': '## Phase 1: Other\n- [ ] Not this\n', '.codedeck/runs/ab12/plan.md': '## Phase 1: Old\n- [ ] Nor this\n' };
    const content = fileOf({ progressFile: 'docs/todos/shop.md' });
    const found = units(content, { files, brief: `See docs/other.md first. ${lineOf(content)}` });
    expect(found).toMatchObject({ source: 'docs/todos/shop.md', heading: 'Phase 2: Logout', later: ['Phase 3: Reset'] });
    expect(found.units.map(unit => [unit.id, unit.text])).toEqual([['T1', 'Add the button']]);
  });

  it('is the brief itself once every phase is ticked, so that a repair can follow', () => {
    const found = units(fileOf({ progressFile: 'todo.md' }), { files: { 'todo.md': '## Phase 1: Login\n- [x] Add it\n', 'docs/other.md': PHASES } });
    expect(found).toMatchObject({ source: null, heading: null, later: [] });
    expect(found.units.map(unit => unit.id)).toEqual(['B1']);
  });

  it('keeps to the phases the request pinned, and names the later ones as not to be built', () => {
    const files = { 'todo.md': PHASES };
    const found = units(fileOf({ progressFile: 'todo.md', phases: [3] }), { files });
    expect(found).toMatchObject({ heading: 'Phase 3: Reset', later: [] });
    expect(units(fileOf({ progressFile: 'todo.md', phases: [2] }), { files })).toMatchObject({ heading: 'Phase 2: Logout', later: ['Phase 3: Reset'] });
  });

  it('starts with the open task in pinned Phase 0 and keeps later work out of this round', () => {
    const files = { 'todo.md': '## Phase 0: Skeleton\n- [ ] Create the app\n\n' + PHASES };
    const content = fileOf({ progressFile: 'todo.md', phases: [0], obligations: [obligation('R1', 'Create the app', { phase: 0 })] });
    const found = units(content, { files });
    expect(found.heading).toBe('Phase 0: Skeleton');
    expect(found.units.map(unit => unit.text)).toEqual(['Create the app']);
    expect(found.later).toContain('Phase 2: Logout');
  });

  it('is the brief itself once the pinned phases are ticked, though later ones are open', () => {
    const found = units(fileOf({ progressFile: 'todo.md', phases: [2] }), { files: { 'todo.md': PHASES.replace('[ ] Add the button', '[x] Add the button') } });
    expect(found).toMatchObject({ source: null, heading: null });
    expect(found.units.map(unit => unit.id)).toEqual(['B1']);
  });

  it('keeps the pinned phases and the protection of the owner\'s decisions together', () => {
    const both = { progressFile: 'todo.md', phases: [3], decisions: 'owner-v1' };
    const read = (more, todo = PHASES) => units(fileOf({ ...both, ...more }), { files: { 'todo.md': todo } });
    expect(read()).toMatchObject({ heading: 'Phase 3: Reset', later: [], decisions: 'owner-v1' });
    expect(read({}, PHASES.replace('[ ] Add the mail', '[x] Add the mail'))).toMatchObject({ heading: null, decisions: 'owner-v1' });
    expect(() => read({ phases: [-1] })).toThrow(/phases must be/);
    expect(() => read({ decisions: 'owner-v2' })).toThrow(/decisions must be owner-v1/);
  });

  it.each([[[]], [[-1]], [[0, 0]], [[3, 2]], [[0.5]], [[Number.MAX_SAFE_INTEGER + 1]], ['2'], [null]])('refuses the pinned phases %j', phases => {
    expect(() => units(fileOf({ progressFile: 'todo.md', phases }), { files: { 'todo.md': PHASES } })).toThrow(/phases must be/);
  });

  it('gives the obligations when the progress file has no phases', () => {
    expect(units(fileOf({ progressFile: 'todo.md' }), { files: { 'todo.md': '- [ ] Totals\n' } }).units).toHaveLength(3);
  });

  it('gives a diagnosis its obligations, because nothing of a todo may be ticked for it', () => {
    const found = units(fileOf({ intent: 'diagnose', progressFile: 'todo.md' }), { files: { 'todo.md': PHASES } });
    expect(found).toMatchObject({ source: null, heading: null, intent: 'diagnose' });
    expect(found.units).toHaveLength(3);
  });

  it('takes an absolute path into the worktree, and the same line twice', () => {
    const content = fileOf();
    const brief = `${lineOf(content)} ${lineOf(content)}`;
    expect(units(content, { brief }).units).toHaveLength(3);
    expect(units(content, { brief: lineOf(content, path.join(root, FILE)) }).units).toHaveLength(3);
  });

  it.each([
    ['no line', () => 'Build it.', /OBLIGATIONS line/],
    ['two different lines', content => `${lineOf(content)} ${lineOf('other')}`, /more than one OBLIGATIONS line/],
    ['a wrong sha256', () => lineOf('changed'), /sha256/],
    ['a sha256 cut short', content => lineOf(content).replace(sha(content), sha(content).slice(1)), /sha256/],
    ['a path outside the run notes', content => lineOf(content, 'obligations.json'), /\.codedeck\/runs/],
    ['a path that climbs out', content => lineOf(content, '.codedeck/runs/ab12/../../../obligations.json'), /\.codedeck\/runs/],
    ['a missing file', content => lineOf(content, '.codedeck/runs/zz99/obligations.json'), /\.codedeck\/runs/],
  ])('refuses %s', (_name, brief, message) => {
    const content = fileOf();
    expect(() => units(content, { brief: brief(content), files: { 'obligations.json': content } })).toThrow(message);
  });

  it('refuses a file that is a link out of the run notes', () => {
    const content = fileOf();
    writeFiles(root, { [FILE]: content, 'elsewhere.json': content });
    rmSync(path.join(root, FILE));
    symlinkSync(path.join(root, 'elsewhere.json'), path.join(root, FILE));
    expect(() => readUnits({ brief: lineOf(content), worktree: root, adaptive: true })).toThrow(/\.codedeck\/runs/);
  });

  const one = change => ({ obligations: [{ ...obligation('R1', 'Totals'), ...change }] });
  const source = change => one({ source: { ...obligation('R1', 'x').source, ...change } });
  it.each([
    ['version', { version: 2 }], ['intent', { intent: 'guess' }], ['progressFile', { progressFile: '' }], ['progressFile', { progressFile: '../todo.md' }],
    ['progressFile', { progressFile: 'missing.md' }], ['obligations', { obligations: [] }], ['obligations', { obligations: null }],
    ['extra', { extra: 1 }], ['obligations[0]', { obligations: [null] }], ['obligations[0].id', one({ id: '' })], ['obligations[0].text', one({ text: '' })],
    ['obligations[0].text', one({ text: 'x'.repeat(1001) })], ['obligations[0].occurrence', one({ occurrence: 0 })], ['obligations[0].phase', one({ phase: '1' })],
    ['obligations[0].more', one({ more: 1 })], ['obligations[0].source', one({ source: null })], ['obligations[0].source.path', source({ path: '' })],
    ['obligations[0].source.digest', source({ digest: 'abc' })], ['obligations[0].source.line', source({ line: 0 })],
    ['obligations[0].source.section', source({ section: 3 })], ['obligations[0].source.more', source({ more: 1 })],
    ['obligations[1].id', { obligations: [REPORTS[0], REPORTS[0]] }],
  ])('names the field %s that is wrong (%#)', (field, change) => {
    const thrown = (() => { try { units(fileOf(change)); return null; } catch (error) { return error.message; } })();
    expect(thrown).toContain(`${FILE}: ${field} `);
  });

  it('names a required field that is absent, and a file that is not JSON', () => {
    const { phase, ...rest } = REPORTS[0];
    expect(() => units(fileOf({ obligations: [rest] }))).toThrow(/obligations\[0\]\.phase /);
    expect(() => units('{')).toThrow(/JSON/);
  });

  it('leaves every other brief as it was, an OBLIGATIONS line included', () => {
    const content = fileOf();
    writeFiles(root, { [FILE]: content, 'docs/other.md': PHASES });
    const brief = `See docs/other.md. ${lineOf(content)}`;
    expect(readUnits({ brief, worktree: root })).toEqual(readUnits({ brief: 'See docs/other.md.', worktree: root }));
    expect(readUnits({ brief, worktree: root, adaptive: false })).not.toHaveProperty('intent');
    expect(() => readUnits({ brief, worktree: root, adaptive: 'yes' })).toThrow(/adaptive.*boolean/);
  });
});

describe('the board of one member', () => {
  let run;
  let board;
  let who;
  const deliver = { intent: 'deliver' };
  beforeEach(() => {
    run = scriptedRun({ members: 1, staffing: 'self', limits: { active: 4, total: 4 } });
    board = createBoard({ db: run.db, home: run.home, adaptive: deliver });
    who = run.as('m1');
    board.claim(who, { id: 'P0' });
  });
  afterEach(() => run.close());
  const plan = (pieces, scope = 'phase') => board.planAdd(who, { scope, reason: 'as asked', pieces });
  const holder = id => board.read(run.runId).pieces.find(piece => piece.id === id);
  const merge = id => board.merged(run.runId, { piece: id, changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built' });

  it('says which policy it has, and refuses one that is damaged or paired', () => {
    expect(board.adaptive).toEqual(deliver);
    expect(run.board.adaptive).toBeNull();
    for (const adaptive of [true, {}, { intent: 'guess' }, { intent: 'deliver', more: 1 },
      { ...deliver, autoEval: undefined }, { ...deliver, barrier: undefined }, { ...deliver, autoEval: null }, { ...deliver, barrier: 1 }]) {
      expect(() => createBoard({ db: run.db, home: run.home, adaptive })).toThrow(/adaptive/);
    }
    expect(() => createBoard({ db: run.db, home: run.home, adaptive: deliver, paired: true })).toThrow(/paired/);
  });

  it('takes a plan of one piece, and its planner goes on with it at once', () => {
    const added = plan([planned('all', ['T1', 'T2'], ['src/'])]);
    expect(added.pieces).toEqual({ all: 'P1' });
    expect(added.claimed).toMatchObject({ id: 'P1', status: 'claimed', claimed_by: 'm1' });
    expect(board.status(who).holds.id).toBe('P1');
    expect(holder('P0').status).toBe('merged');
    expect(run.db.prepare("SELECT count(*) FROM events WHERE kind = 'claim' AND subject = 'P1' AND actor = 'm1'").pluck().get()).toBe(1);
  });

  it('claims the first piece that can be built, not one that waits for another', () => {
    const first = planned('page', ['T1'], ['page/'], ['api']);
    const second = { ...planned('mail', ['T1'], ['mail/']), merge_after: ['api'] };
    expect(plan([first, second, planned('api', ['T2'], ['api/'])]).claimed.id).toBe('P3');
  });

  it('keeps the plan and the claim together: a refused plan leaves nothing', () => {
    const before = dump(run.db);
    expect(() => plan([planned('later', ['T1', 'T2', 'T3'], ['src/'])])).toThrow(/T3, which is not a unit/);
    expect(() => plan([planned('part', ['T1'], ['src/'])])).toThrow(/no piece covers T2/);
    expect(dump(run.db)).toEqual(before);
  });

  it('goes on in the order of the plan', () => {
    plan([planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/']), planned('c', ['T2'], ['c/'])]);
    merge('P1');
    expect(() => board.claim(who, { id: 'P3' })).toThrow(/P2.*first/);
    expect(board.claim(who, { id: 'P2' }).status).toBe('claimed');
    merge('P2');
    expect(board.claim(who, { id: 'P3' }).status).toBe('claimed');
  });

  it('never lets its one member hold a piece that cannot be merged yet', () => {
    plan([planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/'], ['c']), { ...planned('d', ['T2'], ['d/']), merge_after: ['c'] }, planned('c', ['T2'], ['c/'])]);
    expect(() => board.pieceAmend(who, { id: 'P1', merge_after: ['P4'] })).toThrow();
    merge('P1');
    expect(() => board.claim(who, { id: 'P3' })).toThrow(/P4/);
    // The one that waits does not stand before the one it waits for.
    expect(board.claim(who, { id: 'P4' }).status).toBe('claimed');
  });

  it('refuses admission without a piece and estimate', () => {
    plan([planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/'])]);
    const before = dump(run.db);
    expect(() => board.recruit(who, { config: 'builder', reason: 'more', handoff: 'help' })).toThrow(/piece.*estimate/);
    expect(dump(run.db)).toEqual(before);
  });

  it('takes a repair of an adaptive brief as a follow-up of one piece', () => {
    expect(plan([planned('repair', ['B1'], ['src/'])], 'follow_up')).toMatchObject({ scope: 'follow_up', claimed: { id: 'P1' } });
  });

  it('records a turn that split and built as building, and one that only split as splitting', () => {
    const closing = () => JSON.parse(run.db.prepare("SELECT detail FROM events WHERE kind = 'turn_closed' ORDER BY id DESC").pluck().get()).work;
    const end = number => board.endTurn(run.runId, 'm1', number, { outcome: 'ok', exitCode: 0, conversationId: null, tokens: null, costUsd: null, totals: { tokens: false, cost: false } });
    end(board.startTurn(run.runId, 'm1'));
    expect(closing()).toBe('split');
    const second = board.startTurn(run.runId, 'm1');
    plan([planned('all', ['T1', 'T2'], ['src/'])]);
    end(second);
    expect(closing()).toBe('piece');
  });

  it('records a turn that also claimed the split as building', () => {
    board.release(who, { reason: 'begin again' });
    const turn = board.startTurn(run.runId, 'm1');
    board.claim(who, { id: 'P0' });
    plan([planned('all', ['T1', 'T2'], ['src/'])]);
    board.endTurn(run.runId, 'm1', turn, { outcome: 'ok', exitCode: 0, conversationId: null, tokens: null, costUsd: null, totals: { tokens: false, cost: false } });
    expect(JSON.parse(run.db.prepare("SELECT detail FROM events WHERE kind = 'turn_closed'").pluck().get()).work).toBe('piece');
  });

  it('refuses obligations of another intent than the one it was started for', () => {
    const found = { source: null, heading: null, later: [], intent: 'diagnose', units: [{ id: 'T1', text: 'R1: x', line: null, digest: sha('R1: x') }] };
    expect(() => board.rebrief(run.runId, { brief: 'x', found })).toThrow(/intent/);
    expect(() => board.rebrief(run.runId, { brief: 'x', found: { ...found, intent: 'deliver' } })).not.toThrow();
  });
});

describe('boards without a policy', () => {
  let run;
  afterEach(() => run.close());

  it.each(['fixed', 'self'])('%s: the planner claims by itself, and in any order', staffing => {
    run = scriptedRun({ members: 1, staffing, limits: { active: 4, total: 4 } });
    expect(run.split([planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/'])])).toEqual({ scope: 'phase', pieces: { a: 'P1', b: 'P2' } });
    expect(run.board.status(run.as('m1')).holds).toBeNull();
    expect(run.board.claim(run.as('m1'), { id: 'P2' }).status).toBe('claimed');
    const recruit = () => run.board.recruit(run.as('m1'), { config: 'builder', reason: 'more', handoff: 'help' });
    if (staffing === 'self') expect(recruit()).toEqual({ recruited: 'm2' });
    else expect(recruit).toThrow(/fixed staffing/);
  });

  it('paired: one piece is refused, and nothing is claimed for the planner', () => {
    run = scriptedRun();
    const board = createBoard({ db: run.db, home: run.home, paired: true });
    const who = run.as('m1');
    board.claim(who, { id: 'P0' });
    const plan = pieces => board.planAdd(who, { scope: 'phase', reason: 'as asked', pieces });
    expect(() => plan([planned('all', ['T1', 'T2'], ['src/'])])).toThrow(/at least two/);
    expect(plan([planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/'])])).toEqual({ scope: 'phase', pieces: { a: 'P1', b: 'P2' } });
    expect(board.status(who).holds).toBeNull();
  });
});

describe('finishing a diagnosis', () => {
  let run;
  afterEach(() => run.close());
  const start = async intent => {
    run = await mergeRun({ inWorkflow: () => true });
    const board = createBoard({ db: run.db, home: run.home, adaptive: intent && { intent } });
    run.board.claim(run.who, { id: 'P1' });
    return createMerge({ board, runId: run.runId, home: run.home, inWorkflow: () => true, services: { env: async () => ({}) } });
  };
  const commit = files => {
    writeFiles(run.member, files);
    git(run.member, 'add', '-A');
    git(run.member, 'commit', '-q', '--no-verify', '-m', 'work');
  };

  it('is accepted without a change, and asks for no tests', async () => {
    const merge = await start('diagnose');
    await expect(merge.finish(run.who, { summary: 'The cache is read too early' })).resolves.toMatchObject({ piece: 'P1' });
    expect(run.piece('P1')).toMatchObject({ status: 'merged', summary: 'The cache is read too early' });
  });

  it('is refused with a committed or an uncommitted file, by name, and accepted once it is undone', async () => {
    const merge = await start('diagnose');
    const before = git(run.worktree, 'status', '--porcelain', '-uall');
    writeFiles(run.member, { 'src/form/form.js': 'one\n' });
    await expect(merge.finish(run.who, { summary: 'Fixed' })).rejects.toThrow(/diagnosis.*src\/form\/form\.js/);
    commit({});
    await expect(merge.finish(run.who, { summary: 'Fixed' })).rejects.toThrow(/diagnosis.*src\/form\/form\.js/);
    expect(run.piece('P1').status).toBe('claimed');
    expect(run.integration()).toBe(run.commit);
    expect(git(run.worktree, 'status', '--porcelain', '-uall')).toBe(before);
    rmSync(path.join(run.member, 'src/form/form.js'));
    commit({});
    await expect(merge.finish(run.who, { summary: 'The cache is read too early' })).resolves.toMatchObject({ piece: 'P1' });
  });

  it.each(['deliver', null])('control: %s merges a change, and still names its tests', async intent => {
    const merge = await start(intent);
    commit({ 'src/form/form.js': 'one\n' });
    await expect(merge.finish(run.who, { summary: 'Built' })).rejects.toThrow(/--tested/);
    await expect(merge.finish(run.who, { summary: 'Built', tested: 'npx vitest run form.test.js | 1 passed' })).resolves.toMatchObject({ piece: 'P1' });
  });
});
