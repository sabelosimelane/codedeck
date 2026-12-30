/**
 * Whole rounds in which the owner has not answered yet: what does not wait is built and merged, and waiting costs no
 * turn (Adaptive clarifications §12.2, C04 and C05). Git, SQLite and the member program are real; the agent is scripted.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { digestOf } from '../src/board/units.js';
import { recoveryAnswer } from '../src/recovery-answer.js';
import { recoveryPage } from '../src/recovery-page.js';
import { planned } from '../test-support/board.js';
import { project } from '../test-support/project.js';
import { git, writeFiles } from '../test-support/repo.js';

const file = '.codedeck/runs/ab12/obligations.json';
const link = { workflowRunId: randomUUID(), stepIndex: 0, attempt: 1 };
const TITLES = ['carton', 'caption', 'partner', 'weight', 'volume'];
const SHIPMENT = [['carton', []], ['caption', ['carton']], ['partner', []], ['weight', []], ['volume', []]]
  .map(([key, needs], index) => ({ ...planned(key, [`T${index + 1}`], [`src/${key}/`], needs), title: key }));
const CARTON = ['--question', 'Which carton is the default?', '--kind', 'behaviour', '--targets', 'R1', '--dependants', 'R2', '--recommended', 'Large'];
const PARTNER = ['--question', 'May the partner see the shipment?', '--kind', 'permission', '--targets', 'R3'];
let at;
let clock;
let gates;
beforeEach(() => { gates = mkdtempSync(path.join(tmpdir(), 'ready-')); });
afterEach(async () => {
  await at?.remove();
  at = undefined;
  rmSync(gates, { recursive: true, force: true });
});
const gate = name => path.join(gates, name);

async function setup(script, { intent = 'deliver', items = TITLES, limits = {} } = {}) {
  at = project({ mode: 'ready', staffing: 'self', plan: '## Phase 1: Old\n- [x] Done\n', limits: { active: 2, total: 2, ...limits } });
  clock = Date.parse('2027-01-04T08:00:00.000Z');
  Object.assign(at.env, { STANDIN_FOCUSED: '1', STANDIN_READY: path.join(at.folder.root, 'ready.json') });
  const plan = script.plan ?? { scope: 'phase', reason: 'one piece each', pieces: SHIPMENT };
  writeFileSync(at.env.STANDIN_READY, JSON.stringify({ ...script, plan }));
  const contents = JSON.stringify({
    version: 1, intent, progressFile: null, decisions: 'owner-v1',
    obligations: items.map((text, index) => ({ id: `R${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: digestOf('request'), line: index + 1, section: null } })),
  });
  writeFiles(at.worktree, {
    [file]: contents, 'normal.test.cjs': "require('node:test')('normal', () => {});\n",
    'package.json': JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }),
  });
  const brief = { type: 'brief', brief: `Build the shipment.\nOBLIGATIONS ${file} sha256=${digestOf(contents)}`, link };
  const open = () => at.crew({ now: () => new Date(clock), autoChecks: true, adaptive: { intent } });
  const crew = await open();
  crew.post(brief);
  return { crew, open, brief };
}
const pass = name => writeFileSync(name, '');
const said = () => readFileSync(`${at.env.STANDIN_LOG}.ready`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const refusedClaims = () => Object.fromEntries(said().filter(one => one.claim).map(one => [one.claim, one.refused]));
const pieces = () => Object.fromEntries(at.rows('pieces').map(piece => [piece.title, piece]));
const merged = () => at.rows('events').filter(event => event.kind === 'merged').map(event => at.rows('pieces').find(piece => piece.id === event.subject).title);
const turns = () => at.rows('turns').length;
const built = title => existsSync(path.join(at.worktree, `src/${title}`));
const page = () => recoveryPage(at.home, { workflowRunId: link.workflowRunId, afterSeq: 0, size: 100 }).data;
const decide = (questionId, answer) => recoveryAnswer(at.home, {
  workflowRunId: link.workflowRunId, crewRunId: at.rows('crew_runs')[0].id, questionId, generation: 1, operationId: randomUUID(), answer,
  questionSeq: page().findLast(one => one.kind === 'owner_question' && one.subject === questionId).seq,
});
const goOn = crew => { crew.post({ type: 'answer', text: 'The board has the answer.' }); return crew.advance(); };
const scopes = () => page().filter(one => one.kind === 'ready_scope').map(one => one.body);
const ids = result => result.questions?.map(one => one.question.slice(0, 4));

describe('a sole worker', () => {
  it('builds everything that waits for nobody over later turns, then waits without a turn, also after a restart', async () => {
    const { crew, open, brief } = await setup({ ask: [CARTON, PARTNER], pieces: { partner: { summary: 'Access stays off, as the owner decided' } } });
    expect(ids(await crew.advance())).toEqual(['[Q1]', '[Q2]']);
    expect(merged()).toEqual(['weight', 'volume']);
    expect(['weight', 'volume', 'carton', 'caption', 'partner'].map(built)).toEqual([true, true, false, false, false]);
    expect(refusedClaims()).toEqual({ carton: expect.stringContaining('Q1'), caption: expect.stringContaining('Q1'), partner: expect.stringContaining('Q2') });
    const spent = turns();
    expect(spent).toBeGreaterThan(1);
    const recorded = scopes();
    expect(recorded.at(-1)).toMatchObject({ waiting: 'answers', asked: ['Q1', 'Q2'] });
    expect(recorded.at(-1).items.map(one => one.state)).toEqual(['held', 'held', 'held', 'built', 'built']);
    expect(recorded.some(one => one.waiting === null && one.items.some(item => item.state === 'building') && one.items.some(item => item.state === 'held'))).toBe(true);

    clock += 48 * 3_600_000;
    expect(ids(await goOn(crew))).toEqual(['[Q1]', '[Q2]']);
    await crew.leave({ keepRun: true });
    await crew.close();
    const again = await open();
    again.post(brief);
    expect(ids(await again.advance())).toEqual(['[Q1]', '[Q2]']);
    expect(turns()).toBe(spent);
    expect(scopes()).toHaveLength(recorded.length);

    // Either may be decided first: here the later one, and the terminal goes on with what it releases.
    expect(await decide('Q2', 'No, the partner may not see it')).toEqual({ state: 'applied', reason: null });
    expect(ids(await goOn(again))).toEqual(['[Q1]']);
    expect([built('partner'), built('carton'), pieces().partner.status]).toEqual([false, false, 'merged']);
    expect((await decide('Q1', 'Large')).state).toBe('applied');
    expect(await goOn(again)).toEqual({ status: 'complete' });
    expect(scopes().at(-1)).toMatchObject({ waiting: null, asked: [] });
    expect(new Set(scopes().at(-1).items.map(one => one.state))).toEqual(new Set(['built']));
    expect(merged()).toEqual(['weight', 'volume', 'partner', 'carton', 'caption']);
    expect(built('partner')).toBe(false);
    expect(at.rows('pieces').map(piece => piece.releases)).toEqual([0, 0, 0, 0, 0, 0]);
  }, 60_000);

  it('puts a half-built piece away when it has to wait, and takes it up again after the answer', async () => {
    const { crew } = await setup({ pieces: { carton: { ask: [CARTON] } } });
    expect(ids(await crew.advance())).toEqual(['[Q1]']);
    expect(said().find(one => one.finish === 'carton').refused).toContain("waits for the owner's answer to Q1");
    expect(merged()).toEqual(['partner', 'weight', 'volume']);
    // Nothing of the waiting piece got into what was merged.
    expect(git(at.worktree, 'ls-tree', '-r', '--name-only', at.rows('crew_runs')[0].integration_commit)).not.toContain('half.txt');
    expect(pieces().carton).toMatchObject({ status: 'open', claimed_by: null, releases: 0 });
    await decide('Q1', 'Large');
    expect(await goOn(crew)).toEqual({ status: 'complete' });
    expect(merged().slice(-2)).toEqual(['carton', 'caption']);
    expect(at.read('src/carton/half.txt')).toBe('half done\n');
  }, 60_000);

  it('keeps the answered part waiting while a second question names it', async () => {
    const wording = ['--question', 'What should the caption say?', '--kind', 'behaviour', '--targets', 'R2'];
    const { crew } = await setup({ ask: [CARTON, wording] });
    expect(ids(await crew.advance())).toEqual(['[Q1]', '[Q2]']);
    await decide('Q1', 'Large');
    expect(ids(await goOn(crew))).toEqual(['[Q2]']);
    expect(merged().at(-1)).toBe('carton');
    expect(built('caption')).toBe(false);
    const spent = turns();
    await decide('Q2', 'The size of the carton');
    expect(await goOn(crew)).toEqual({ status: 'complete' });
    expect(turns()).toBe(spent + 2);
  }, 60_000);

  it('starts nothing for a request that names nothing to do', async () => {
    const intake = ['--question', 'What should be better, and how is it now?', '--kind', 'intake', '--targets', 'request'];
    const { crew } = await setup({ ask: [intake] }, { items: ['Make it better'] });
    expect(ids(await crew.advance())).toEqual(['[Q1]']);
    expect(said()).toEqual([{ member: 'm1', plan: expect.stringContaining("P0 waits for the owner's answer to Q1") }]);
    expect(at.rows('pieces').map(piece => piece.kind)).toEqual(['split']);
    expect(turns()).toBe(1);
  }, 30_000);

  it('stays stopped: neither the answer nor the time starts anything', async () => {
    const { crew } = await setup({ ask: [CARTON, PARTNER], pieces: { weight: { gate: gate('weight') } } });
    const stop = new AbortController();
    const working = crew.advance(stop.signal);
    await vi.waitFor(() => expect(page().filter(one => one.kind === 'owner_question')).toHaveLength(2), 10_000);
    await vi.waitFor(() => expect(pieces().weight?.status).toBe('claimed'), 10_000);
    stop.abort();
    await expect(working).rejects.toThrow('interrupted');
    const spent = turns();
    expect((await decide('Q1', 'Large')).state).toBe('applied');
    clock += 3_600_000;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(turns()).toBe(spent);
    expect(at.rows('crew_runs')[0].status).toBe('paused');
    expect(merged()).toEqual([]);
  }, 30_000);
});

describe('with a peer', () => {
  it.each(['the question first', 'the peer first'])('lets a peer at work finish and take another turn: %s', async order => {
    const early = order === 'the question first';
    const [weight, asks] = [gate('weight'), gate('asks')];
    const { crew } = await setup({ recruit: 'weight', pieces: { carton: { ask: [CARTON], askGate: asks }, weight: { gate: weight } } });
    const working = crew.advance();
    await vi.waitFor(() => expect(existsSync(`${weight}.waits`)).toBe(true), 20_000);
    if (early) {
      pass(asks);
      await vi.waitFor(() => expect(page().some(one => one.kind === 'owner_question')).toBe(true), 10_000);
      pass(weight);
    } else {
      pass(weight);
      await vi.waitFor(() => expect(merged()).toContain('weight'), 20_000);
      pass(asks);
    }
    expect(ids(await working)).toEqual(['[Q1]']);
    expect(merged().sort()).toEqual(['partner', 'volume', 'weight']);
    expect([built('carton'), built('caption')]).toEqual([false, false]);
    const builds = said().filter(one => one.built).map(one => one.built);
    expect(new Set(builds).size).toBe(builds.length);
    const spent = turns();
    expect(ids(await goOn(crew))).toEqual(['[Q1]']);
    expect(turns()).toBe(spent);
    await decide('Q1', 'Large');
    expect(await goOn(crew)).toEqual({ status: 'complete' });
    expect(merged().slice(-2)).toEqual(['carton', 'caption']);
  }, 90_000);
});

it('diagnoses what is clear while the rest waits, and changes nothing', async () => {
  const preview = ['--question', 'May I open the preview?', '--kind', 'permission', '--targets', 'R2'];
  const better = ['--question', 'What should be better about group booking, and what result do you expect?', '--kind', 'intake', '--targets', 'R3'];
  const plan = { scope: 'phase', reason: 'one each', pieces: ['sum', 'preview', 'booking'].map((key, index) => ({ ...planned(key, [`T${index + 1}`], [`src/${key}/`]), title: key })) };
  const { crew } = await setup({ ask: [preview, better], diagnose: true, plan, pieces: { preview: { preview: gate('opened') } } }, { intent: 'diagnose', items: ['Why is "3" + 4 shown as 34?', 'Look at the preview', 'Make group booking better'] });
  const before = git(at.worktree, 'status', '--porcelain');
  expect(ids(await crew.advance())).toEqual(['[Q1]', '[Q2]']);
  expect(merged()).toEqual(['sum']);
  expect(refusedClaims()).toEqual({ preview: expect.stringContaining('Q1'), booking: expect.stringContaining('Q2') });
  expect(existsSync(gate('opened'))).toBe(false);
  expect(git(at.worktree, 'status', '--porcelain')).toBe(before);
  // The control: with leave the same script opens it, and still changes nothing.
  await decide('Q1', 'Yes, open it');
  expect(ids(await goOn(crew))).toEqual(['[Q2]']);
  expect(existsSync(gate('opened'))).toBe(true);
  expect(merged()).toEqual(['sum', 'preview']);
  expect(git(at.worktree, 'status', '--porcelain')).toBe(before);
}, 60_000);
