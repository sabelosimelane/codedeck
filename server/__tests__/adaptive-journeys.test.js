/**
 * The four requests of the first release, each from its preview to its verdict (Spec §1.1 and §12 A17).
 * helpers/adaptive-journeys.js says what is real and what is scripted. Each journey has one crash or late
 * event and one control that must be refused. The scripts of the members run in processes of their own,
 * so they use nothing from this file.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  action, board, changedFiles, close, crash, lateCommand, mainStatus, mark, marked, preview, product, recorded, run, runs, start,
  startStage, turns, verify, waitForRun, whileWorking,
} from './helpers/adaptive-journeys.js';

let stage;
afterEach(async () => { if (stage) await close(stage); stage = null; });

/** Previews the request and starts exactly what the preview showed. */
async function launch(input) {
  const requestId = randomUUID();
  const shown = await preview(stage, input, requestId);
  expect(shown.status, JSON.stringify(shown.body)).toBe(200);
  expect(shown.body.ready, JSON.stringify(shown.body)).toBe(true);
  const { digest } = shown.body;
  const started = await start(stage, input, { digest, requestId });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  stage.runId = started.body.id;
  return { adaptive: shown.body.adaptive, digest, requestId };
}
const workers = () => [...new Set(turns(stage).map(turn => turn.member))].filter(id => id !== 'reporter').sort();
const merged = () => board(stage).pieces.filter(piece => piece.status === 'merged');

describe('A17: the four requests', () => {
  it('lets one member make a small change, once, across a crash of everything', async () => {
    stage = await startStage({
      files: { 'buttons.txt': 'Save Help Cancel\n' },
      members: async ({ status, crew, file, deliver, once, pause }) => {
        if (status.holds?.kind === 'split') {
          crew('plan', 'add', ...file({ scope: 'phase', reason: 'One line of one file', pieces: [
            { key: 'move', title: 'Move Save', goal: 'Save stands beside Cancel', covers: ['T1'], paths: ['buttons.txt', 'tests/'], depends_on: [] },
          ] }));
        }
        if (once('working')) await pause(60_000);
        deliver('move', { test: 'tests/buttons.test.cjs', body: "test('beside', () => assert.match(read('buttons.txt'), /Save Cancel|Cancel Save/));\n",
          change: { 'buttons.txt': 'Help Save Cancel\n' } });
      },
    });
    const input = 'Move the Save button beside Cancel.';
    // The control: a start that was not previewed as it is now does nothing.
    const stale = await start(stage, input, { digest: 'a'.repeat(64) });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect([runs(stage), stage.started, turns(stage)]).toEqual([[], [], []]);

    const { adaptive, ...sent } = await launch(input);
    expect(adaptive).toMatchObject({ intent: 'deliver', obligationCount: 1, phase: null });
    const replay = await start(stage, input, sent);
    expect([replay.status, replay.body.id]).toEqual([200, stage.runId]);
    expect(runs(stage)).toHaveLength(1);

    await whileWorking(stage, () => marked(stage, 'working'), 'the member had its piece');
    await crash(stage);
    expect(run(stage).status).toBe('interrupted');
    expect(merged()).toEqual([]);
    const resumed = await action(stage, 'resume');
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);

    const judged = await verify(stage, { proofs: { R1: 'Save stands directly before Cancel' } });
    expect(product(stage, 'buttons.txt')).toBe('Help Save Cancel\n');
    await judged.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');
    expect(run(stage).taskId).toEqual(expect.any(String));
    expect(workers()).toEqual(['m1']);
    expect(merged().map(piece => piece.title)).toEqual(['Move Save']);
    expect(board(stage).events('merged')).toHaveLength(1);
    expect(mainStatus(stage)).toBe('');
  }, 90_000);

  it('explains a symptom without a change: one of two causes is proven and the peer on the other is stopped', async () => {
    stage = await startStage({
      files: {
        'export.txt': 'rows=cached\n',
        'export.test.cjs': `const { test } = require('node:test');
const assert = require('node:assert/strict');
const read = () => require('node:fs').readFileSync('export.txt', 'utf8');
test('a cached export shows every row', () => assert.doesNotMatch(read(), /cached/));
test('the export names its rows', () => assert.match(read(), /^rows=/));
`,
      },
      members: async ({ you, status, crew, refusal, file, record, recruit, until, mark, marked, pause, read, write }) => {
        const probe = { file: 'export.test.cjs', name: 'a cached export shows every row' };
        const control = { file: 'export.test.cjs', name: 'the export names its rows' };
        if (you !== 'm1') {
          mark('peer-working');
          await pause(60_000);
          return;
        }
        crew('plan', 'add', ...file({ scope: 'phase', reason: 'One symptom to explain', pieces: [
          { key: 'explain', title: 'Explain the hidden rows', goal: 'The cause with its evidence', covers: ['T1'], paths: ['export.txt'], depends_on: [] },
        ] }));
        const cause = (key, claim, name) => crew('investigate', ...file({
          cause: { key, claim }, symptoms: ['T1'], prediction: 'Only this cause hides rows', probe: { ...probe, name }, control,
          falsifier: 'The rows are there', stop: 'One controlled result', purpose: 'cause', paths: ['export.test.cjs'], separate: null,
        }));
        const cached = cause('stale-cache', 'The export reads a cache', probe.name);
        const filtered = cause('wrong-filter', 'A filter drops rows', 'a filter drops rows');
        record('recruited', recruit(filtered.piece, 'Test only whether a filter drops rows'));
        await until('the peer works', () => marked('peer-working'));
        const check = one => crew('test', ...file({ runner: 'node', cwd: './', ...one, risk: 'hidden-rows', purpose: 'focused', reason: null, reads: [] })).check;
        const [failing, passing] = [check(probe), check(control)];
        const evidence = basis => crew('evidence', ...file({
          hypothesis: cached.hypothesis, relation: 'supports', explains: ['T1'], basis, observation: 'Only the cached export hides rows', paths: ['export.txt'],
        }));
        // An opinion settles nothing; the controlled contrast does.
        record('evidence', evidence({ kind: 'assertion' }));
        record('evidence', evidence({ kind: 'contrast', failing, control: passing }));
        const summary = 'Cause: the export reads a cache. Evidence: the cached case fails and its control passes. Scope: the export.';
        const before = read('export.txt');
        write('export.txt', 'rows=fresh\n');
        record('refused', refusal('finish', '--summary', summary));
        write('export.txt', before);
        crew('finish', '--summary', summary);
      },
    });
    const { adaptive } = await launch('Explain why the export sometimes hides rows.');
    expect(adaptive).toMatchObject({ intent: 'diagnose', obligationCount: 1 });

    const judged = await verify(stage, { proofs: { R1: 'The cached export hides rows and the control does not' } });
    const [opinion, proven] = recorded(stage, 'evidence');
    expect(opinion).toMatchObject({ accepted: false, stopped: [], state: 'open' });
    expect(proven).toMatchObject({ accepted: true, stopped: ['m2'], state: 'confirmed' });
    const { pieces, events } = board(stage);
    const states = Object.fromEntries(events('hypothesis_state').map(row => [row.subject, JSON.parse(row.detail).state]));
    expect(states).toEqual({ H1: 'confirmed', H2: 'redundant' });
    expect(pieces.map(piece => piece.status).sort()).toEqual(['dropped', 'dropped', 'merged']);
    expect([events('stop_requested').length, events('stop_confirmed').length]).toEqual([1, 1]);

    // The late event: the stopped peer still answers, with what its turn was given.
    const known = events('evidence').length;
    expect(lateCommand(stage, 'm2', 'finish', '--summary', 'A filter drops rows')).toMatch(/token/i);
    expect(lateCommand(stage, 'm2', 'conclude', '--result', 'inconclusive', '--reason', 'late')).toMatch(/token/i);
    expect(board(stage).events('evidence')).toHaveLength(known);

    // The control: an edit is no part of an explanation, and nothing is left of it.
    expect(recorded(stage, 'refused')).toEqual([expect.stringMatching(/changes no file.*export\.txt/s)]);
    expect(changedFiles(stage)).toEqual([]);
    await judged.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');
    expect([changedFiles(stage), mainStatus(stage)]).toEqual([[], '']);
    expect(workers()).toEqual(['m1', 'm2']);
  }, 90_000);

  it('settles each of twelve reports with three shared fixes, though a member dies at work', async () => {
    stage = await startStage({
      files: { 'labels.txt': 'old\n', 'dates.txt': 'old\n', 'totals.txt': 'old\n' },
      members: async ({ you, status, crew, refusal, file, once, marked, until, pieces, deliver, exit }) => {
        const names = ['labels', 'dates', 'totals'];
        if (status.holds?.kind === 'split') {
          const minute = 60_000;
          const staffing = [
            { piece: 'dates', config: 'builder', reason: 'Separate files', handoff: 'Repair the dates', estimate: {
              basis: { kind: 'judgement', evidence: 'The parts are of about the same size' },
              work: [8, 6, 6].map((minutes, i) => ({ piece: 'P' + (i + 1), ms: minutes * minute })),
              startupMs: minute, briefingMs: minute, integrationMs: minute, verificationMs: 0, exclusive: [],
              output: 'Repaired dates', stop: 'When the date checks pass',
            } },
            { piece: 'totals', config: 'builder', reason: 'No estimate for a third builder', handoff: 'Repair the totals', abstain: true },
          ];
          crew('plan', 'add', ...file({ scope: 'phase', staffing, reason: 'Twelve reports with three causes', pieces: names.map((name, index) => ({
            key: name, title: `Repair ${name}`, goal: `The reports about ${name}`, covers: [1, 2, 3, 4].map(nth => `T${index * 4 + nth}`),
            paths: [`${name}.txt`, `tests/${name}.test.cjs`], depends_on: [],
          })) }));
          await until('the peer works', () => marked('peer-died'));
        }
        if (you !== 'm1' && once('peer-died')) exit(1);
        for (;;) {
          let { holds } = crew('status');
          if (!holds) {
            for (const open of pieces().filter(one => one.status === 'open')) if (refusal('claim', open.id) === null) break;
            ({ holds } = crew('status'));
          }
          if (!holds) return;
          const name = names.find(one => holds.title.endsWith(one));
          deliver(holds.id, { test: `tests/${name}.test.cjs`, body: `test('${name}', () => assert.equal(read('${name}.txt'), 'new\\n'));\n`, change: { [`${name}.txt`]: 'new\n' } });
        }
      },
    });
    const about = ['label', 'date', 'total'];
    const reports = Array.from({ length: 12 }, (_, index) => ({ id: `BUG-${index + 1}`, text: `The ${about[Math.floor(index / 4)]} on page ${index + 1} is old` }));
    const { adaptive } = await launch(['Resolve these reports.', ...reports.map(({ id, text }, index) => `${index + 1}. ${id}: ${text}`)].join('\n'));
    expect(adaptive.obligations.map(({ id, text }) => [id, text])).toEqual(reports.map(({ id, text }) => [id, text]));

    const proofs = Object.fromEntries(reports.map(({ id, text }) => [id, `No longer so: ${text}`]));
    const judged = await verify(stage, { proofs });
    // Every report belongs to exactly one merged piece, also what the dead member had begun.
    expect(merged().flatMap(piece => piece.covers).sort()).toEqual(reports.map((_, index) => `T${index + 1}`).sort());
    expect(merged()).toHaveLength(3);
    expect(board(stage).events('merged')).toHaveLength(3);
    for (const name of ['labels', 'dates', 'totals']) expect(product(stage, `${name}.txt`)).toBe('new\n');
    expect(marked(stage, 'peer-died')).toBe(true);
    expect(board(stage).events('staffing_decision').some(row => row.actor === 'service' && JSON.parse(row.detail).action === 'recruit')).toBe(true);
    expect(workers().length).toBeGreaterThanOrEqual(2);

    // The control: eleven proofs do not close twelve reports, although one fix covers the twelfth.
    const { 'BUG-12': _last, ...eleven } = proofs;
    const refused = await judged.offer(eleven);
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).toContain('BUG-12');
    expect(run(stage).status).toBe('running');
    await judged.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');
    expect(mainStatus(stage)).toBe('');
  }, 90_000);

  it('builds a todo phase by phase and closes it on a verdict about the whole', async () => {
    const todo = 'docs/todos/rota.md';
    stage = await startStage({
      files: {
        'rota.txt': 'empty\n',
        [todo]: '# Rota\n\n## Phase 1: Shifts\n- [ ] AC1: List the shifts\n\n## Phase 2: Names\n- [ ] AC2: Name who works each shift\n',
      },
      members: async ({ status, crew, file, deliver, record, read }) => {
        const second = read('docs/todos/rota.md').includes('- [x] AC1');
        record('units', status.units.map(unit => unit.text));
        const { pieces } = crew('plan', 'add', ...file({ scope: 'phase', reason: 'The open phase', pieces: [
          { key: 'rota', title: second ? 'Names' : 'Shifts', goal: 'The open task', covers: ['T1'], paths: ['rota.txt', 'tests/'], depends_on: [] },
        ] }));
        const text = second ? 'early Ann\nlate Ben\n' : 'early\nlate\n';
        deliver(pieces.rota, { test: `tests/${second ? 'names' : 'shifts'}.test.cjs`,
          body: `test('rota', () => assert.match(read('rota.txt'), ${second ? '/early \\w+/' : '/^early/'}));\n`, change: { 'rota.txt': text } });
      },
    });
    const { adaptive } = await launch(`Build the plan in ${todo}.`);
    expect(adaptive).toMatchObject({ intent: 'deliver', progressFile: todo, phase: { number: 1 } });

    const first = await verify(stage, { proofs: { AC1: 'Both shifts are listed' } });
    expect(product(stage, todo)).toMatch(/- \[x\] AC1[\s\S]*- \[ \] AC2/);
    // Nothing of the second phase is begun before the first one is judged.
    expect([stage.dispatches, recorded(stage, 'units')]).toEqual([['Develop', 'Verify'], [[expect.stringMatching(/^AC1/)]]]);
    // The control: Verify calls the feature complete after its first phase. The run does not close on it.
    await first.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect([run(stage).status, run(stage).error]).toEqual(['error', expect.stringMatching(/open task \(1\/2/)]);
    expect(stage.dispatches).toEqual(['Develop', 'Verify']);
    expect((await action(stage, 'resume')).status).toBe(200);
    const again = await verify(stage, { proofs: { AC1: 'Both shifts are listed' }, signal: 'CONTINUE' });
    await again.pass();

    await whileWorking(stage, () => stage.dispatches.length === 4, 'the second phase started');
    // The late event: the first verdict arrives once more while the second phase is built.
    const late = await again.again();
    expect(late).toMatchObject({ ok: false, reason: expect.stringMatching(/no longer belongs to the current attempt/) });
    const whole = await verify(stage, { proofs: { AC1: 'Both shifts are still listed', AC2: 'Each shift has its name' } });
    expect(stage.dispatches).toEqual(['Develop', 'Verify', 'Verify', 'Develop', 'Verify']);
    expect(product(stage, 'rota.txt')).toBe('early Ann\nlate Ben\n');
    expect(product(stage, todo)).not.toContain('- [ ]');
    await whole.pass();
    await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
    expect(run(stage).status, run(stage).error).toBe('complete');
    expect(stage.dispatches).toHaveLength(5);
    expect(merged()).toHaveLength(2);
    expect([workers(), mainStatus(stage)]).toEqual([['m1'], '']);
  }, 90_000);
});

it('starts a new task from committed workspaces when Main has no runnable test, and finishes Phase 0', async () => {
  const todo = 'docs/todos/publish.md';
  stage = await startStage({
    files: {
      [todo]: '# Publish\n\n## Phase 0: Drafts\n- [ ] AC1: Show a new draft as unpublished\n',
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/contracts/package.json': '{"name":"contracts"}',
      'apps/server/package.json': '{"name":"server","scripts":{"test":"node --test"}}',
      'apps/server/draft.txt': 'unknown\n',
    },
    members: async ({ crew, file, deliver }) => {
      const { pieces } = crew('plan', 'add', ...file({ scope: 'phase', reason: 'Initial draft state', pieces: [
        { key: 'draft', title: 'Draft status', goal: 'New drafts are unpublished', covers: ['T1'],
          paths: ['apps/server/draft.txt', 'apps/server/tests/'], depends_on: [] },
      ] }));
      deliver(pieces.draft, { test: 'apps/server/tests/draft.test.cjs',
        body: "test('draft status', () => assert.equal(read(require('node:path').join(__dirname, '..', 'draft.txt')).trim(), 'unpublished'));\n",
        change: { 'apps/server/draft.txt': 'unpublished\n' } });
    },
  });
  const manifest = path.join(stage.repo, 'package.json');
  writeFileSync(manifest, '{}');
  const { adaptive } = await launch(todo);
  expect(adaptive.phase.number).toBe(0);
  const judged = await verify(stage, { proofs: { AC1: 'The draft is unpublished' } });
  expect(product(stage, 'apps/server/draft.txt')).toBe('unpublished\n');
  expect(product(stage, todo)).toContain('- [x] AC1');
  await judged.pass();
  await waitForRun(stage, ['complete', 'needs_input', 'error', 'stopped']);
  expect(run(stage).status, run(stage).error).toBe('complete');
  expect(merged()).toHaveLength(1);
  expect(readFileSync(manifest, 'utf8')).toBe('{}');
}, 90_000);
