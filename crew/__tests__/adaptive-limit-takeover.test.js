/** An adaptive round whose builder meets its usage limit. Agents are scripted, names invented. */
import { createHash } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/board/db.js';
import { createBoard } from '../src/board/board.js';
import { ALL_FAILED } from '../src/service-questions.js';
import { readSettings, saveSettings } from '../src/settings.js';
import { profile } from '../test-support/profile.js';
import { project } from '../test-support/project.js';
import { git, writeFiles } from '../test-support/repo.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const FILE = '.codedeck/runs/1234abcd/obligations.json';
const AGY = { name: 'quick', provider: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', count: 1 };
const CLAUDE = profile().members[0];
let at;
afterEach(async () => { await at?.remove(); at = null; });

/** `agy` is refused on every turn. `first` is what it does with its turn before that, in the shell. */
function setup({ members = [AGY, CLAUDE], limits = {}, first = '', mode = 'adaptive', texts = ['Build the export'], reporter = 'builder', resets = '83h48m18s' } = {}) {
  at = project({ staffing: 'self', mode, plan: '## Phase 1: Old\n- [x] Done\n' });
  const contents = `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: texts.map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: hash(texts.join('\n')), line: index + 1, section: null },
  })) })}\n`;
  writeFiles(at.worktree, {
    [FILE]: contents,
    'brief.md': `Work on this request.\nOBLIGATIONS ${FILE} sha256=${hash(contents)}\n`,
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
  });
  writeFiles(at.home, { 'profiles.json': JSON.stringify({ version: 1, profiles: {
    standard: profile({ staffing: 'self', members, reporter, limits: { ...profile().limits, active: 1, total: 2, ...limits } }),
  } }) });
  const id = '3e287df2-9039-4d8b-aa31-e50c4cfd43ea';
  const refusal = [
    { event: 'init', conversation_id: id },
    { event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: `Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${resets}.` } },
  ].map(line => JSON.stringify(line)).join('\n');
  const agy = path.join(at.folder.root, 'bin', 'agy');
  writeFileSync(agy, `#!/bin/sh\ncat > /dev/null\n${first}\ncat <<'END'\n${refusal}\nEND\nexit 3\n`);
  chmodSync(agy, 0o755);
}
const open = () => at.crew({ autoChecks: true, adaptive: { intent: 'deliver', autoEval: true, barrier: true } });
const begin = async () => {
  const crew = await open();
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  return crew;
};
const builders = () => at.rows('members').filter(one => one.id !== 'reporter').map(one => [one.id, one.config.provider, one.status]);
const works = () => at.rows('pieces').filter(piece => piece.kind === 'work');
const outcomes = id => at.rows('turns').filter(turn => turn.member_id === id).map(turn => turn.outcome);

it('hands the round to another agent of the profile, which finishes it', async () => {
  setup();
  await expect((await begin()).advance(AbortSignal.timeout(50_000))).resolves.toEqual({ status: 'complete' });
  expect(builders()).toEqual([['m1', 'agy', 'retired'], ['m2', 'claude', expect.stringMatching(/idle|waiting/)]]);
  expect(outcomes('m1')).toEqual(['usage_limit']);
  expect(works().map(piece => piece.status)).toEqual(['merged']);
  expect(at.printed).toContain(`m2 (claude, ${CLAUDE.model}) takes over from m1`);
  expect(at.rows('questions')).toEqual([]);
}, 60_000);

it('keeps what the first had begun, and tells the next where it is', async () => {
  setup({ first: 'echo half > begun.txt' });
  await (await begin()).advance(AbortSignal.timeout(50_000));
  const kept = at.printed.find(line => line.startsWith('Work of m1 that was not merged is kept at ')).split(' ').at(-1);
  expect(git(at.worktree, 'show', `${kept}:begun.txt`)).toContain('half');
  const prompt = at.turns().find(turn => turn.member === 'm2').prompt;
  expect(prompt).toContain(`m1 reached its usage limit`);
  expect(prompt).toContain(kept);
}, 60_000);

it('keeps the alternate in the next round until the first provider resets', async () => {
  setup();
  const crew = await begin();
  await crew.advance(AbortSignal.timeout(50_000));
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  await crew.advance(AbortSignal.timeout(50_000));
  expect(builders().map(([id, , status]) => [id, status === 'retired'])).toEqual([['m1', true], ['m2', false]]);
  expect(outcomes('m2')).toEqual(['ok', 'ok']);
  expect(works().map(piece => piece.status)).toEqual(['merged', 'merged']);
}, 60_000);

async function parkedCrew(options) {
  setup(options);
  const stop = new AbortController();
  const crew = await at.crew({
    autoChecks: true, adaptive: { intent: 'deliver', autoEval: true, barrier: true },
    print(line) { if (line.includes('reached the usage limit')) stop.abort(); },
  });
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  await expect(crew.advance(stop.signal)).rejects.toThrow(/interrupted/);
  await crew.close();
  const db = openDatabase(path.join(at.home, 'crew.db'));
  try {
    const board = createBoard({ db, home: at.home, adaptive: { intent: 'deliver', autoEval: true, barrier: true } });
    const [{ id }] = at.rows('crew_runs');
    board.endMember(id, 'm1', 'failed');
    board.ask(id, { question: ALL_FAILED, recommended: 'retry' });
    board.setRun(id, { status: 'asking' });
  } finally {
    db.close();
  }
  return open();
}

it('arms only a quota service question, using the earliest available provider with room', async () => {
  const again = await parkedCrew();
  const db = openDatabase(path.join(at.home, 'crew.db'));
  try {
    const board = createBoard({ db, home: at.home, adaptive: { intent: 'deliver', autoEval: true, barrier: true } });
    const [{ id }] = at.rows('crew_runs');
    expect(again.parkedQuotaDelay()).toBe(0);
    board.record(id, 'provider_limit', 'claude', new Date(Date.now() + 60_000).toISOString());
    expect(again.parkedQuotaDelay()).toBeGreaterThan(50_000);
    expect(again.parkedQuotaDelay()).toBeLessThanOrEqual(60_000);
    expect(at.rows('questions')[0].answer).toBeNull();
    board.setRun(id, { status: 'paused' });
    expect(again.parkedQuotaDelay()).toBeNull();
    board.setRun(id, { status: 'asking' });
    board.ask(id, { question: 'Which schema?', recommended: 'The first' });
    expect(again.parkedQuotaDelay()).toBeNull();
  } finally {
    db.close();
  }
}, 60_000);

it.each([true, false])('hands over an already parked turn without retrying the provider (auto-answer=%s)', async answered => {
  const again = await parkedCrew();
  if (answered) again.post({ type: 'answer', text: 'Proceed with your recommendations.' });
  await expect(again.advance(AbortSignal.timeout(50_000))).resolves.toEqual({ status: 'complete' });
  expect(outcomes('m1')).toEqual(['usage_limit']);
  expect(outcomes('m2')).toEqual(['ok']);
  expect(at.rows('questions')).toEqual([expect.objectContaining({ answer: expect.any(String) })]);
  expect(at.rows('events').filter(row => row.kind === 'revived')).toEqual([]);
}, 60_000);

it('hands reporting to an eligible provider when the configured reporter is already exhausted', async () => {
  setup({ reporter: 'quick' });
  await expect((await begin()).advance(AbortSignal.timeout(50_000))).resolves.toEqual({ status: 'complete' });
  expect(outcomes('reporter')).toEqual(['ok']);
  expect(at.rows('members').find(one => one.id === 'reporter').config.provider).toBe('claude');
}, 60_000);

it('asks a reporter once when its limit claims to end at once, and hands over', async () => {
  setup({ members: [CLAUDE, AGY], reporter: 'quick', resets: '0s' });
  await expect((await begin()).advance(AbortSignal.timeout(8_000))).resolves.toEqual({ status: 'complete' });
  expect(outcomes('reporter')).toEqual(['usage_limit', 'ok']);
}, 30_000);

it('frees the piece of a helper at its limit, and the builder that is left finishes it', async () => {
  setup({
    mode: 'staffing-auto', texts: ['Build the export', 'Build the filter'], limits: { active: 2 },
    // The stand-in recruits the agent named `builder`, and waits until its helper is at work.
    members: [{ ...CLAUDE, name: 'lead' }, { ...AGY, name: 'builder' }], reporter: 'lead', first: 'touch "$STANDIN_LOG.met-1-m2"',
  });
  await expect((await begin()).advance(AbortSignal.timeout(50_000))).resolves.toEqual({ status: 'complete' });
  expect(builders()).toEqual([['m1', 'claude', expect.stringMatching(/idle|waiting/)], ['m2', 'agy', 'retired']]);
  expect(outcomes('m2')).toEqual(['usage_limit']);
  expect(works().map(piece => piece.status)).toEqual(['merged', 'merged']);
  expect(at.printed).toContain('m2 leaves the round, and the others go on with its work');
}, 60_000);

it.each([
  ['every agent is of that provider', { members: [AGY, { ...AGY, name: 'other' }, { ...CLAUDE, provider: 'agy' }] }],
  ['the round has no place left', { limits: { total: 1 } }],
])('waits for the limit when %s', async (_label, given) => {
  setup(given);
  const stop = new AbortController();
  const advancing = (await begin()).advance(stop.signal);
  const timer = setInterval(() => {
    if (at.printed.some(line => line.includes('m1 reached the usage limit of agy; it waits until'))) setTimeout(() => stop.abort(), 500);
  }, 50);
  await expect(advancing).rejects.toThrow(/interrupted/);
  clearInterval(timer);
  expect(builders().map(([id]) => id)).toEqual(['m1']);
}, 30_000);

it('lets a builder that failed before this was known try once, and then hands over', async () => {
  setup({ limits: { total: 3 } });
  const agy = path.join(at.folder.root, 'bin', 'agy');
  writeFileSync(agy, '#!/bin/sh\ncat > /dev/null\nexit 3\n');
  const crew = await begin();
  await expect(crew.advance(AbortSignal.timeout(50_000))).resolves.toMatchObject({ status: 'needs_input' });
  expect(builders()).toEqual([['m1', 'agy', 'failed']]);
  await crew.close();
  writeFileSync(agy, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ event: 'error', error: 'Individual quota reached.' })}'\nexit 3\n`);
  const again = await open();
  again.post({ type: 'answer', text: 'Proceed with your recommendations.' });
  await expect(again.advance(AbortSignal.timeout(50_000))).resolves.toEqual({ status: 'complete' });
  expect(builders().map(one => one[1])).toEqual(['agy', 'claude']);
}, 90_000);

it('resumes a quota wait with the edited lineup in the same round and worktree', async () => {
  setup({ members: [AGY], reporter: 'quick', limits: { total: 1 } });
  at.env.STANDIN_FOCUSED = '1';
  const crew = await open();
  const link = { workflowRunId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', stepIndex: 0, attempt: 1 };
  const brief = { type: 'brief', brief: at.read('brief.md'), link };
  crew.post(brief);
  const stop = new AbortController();
  const working = crew.advance(stop.signal);
  try {
    await vi.waitFor(() => expect(at.printed).toContain('Waiting for quota. Resume can refresh the crew.'), { timeout: 8000 });
    const [before] = at.rows('members');
    const { revision } = readSettings(at.home);
    saveSettings(at.home, { revision, enabled: true, profiles: { standard: profile({ staffing: 'self' }) } });
    expect(builders()[0][1]).toBe('agy');
    crew.post({ ...brief, link: { ...link, attempt: 2 } });
    await expect(working).resolves.toEqual({ status: 'complete' });
    expect(at.rows('members')).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'm1', worktree: before.worktree, config: CLAUDE }),
      expect.objectContaining({ id: 'reporter', config: CLAUDE }),
    ]));
    expect(at.rows('crew_runs')[0]).toMatchObject({ round: 1, profile: { limits: { total: 1 }, members: [CLAUDE] } });
    expect(outcomes('m1')).toEqual(['usage_limit', 'ok']);
    expect(at.turns()[0].argv).toContain('--session-id');
  } finally {
    stop.abort();
    await Promise.allSettled([working]);
  }
}, 40_000);

it('takes the brief of a Resume while a parked turn waits for its quota, and says that it waits', async () => {
  const again = await parkedCrew({ members: [AGY], reporter: 'quick', limits: { total: 1 } });
  at.env.STANDIN_FOCUSED = '1';
  const stop = new AbortController();
  const link = { workflowRunId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', stepIndex: 0, attempt: 1 };
  again.post({ type: 'brief', brief: at.read('brief.md'), link });
  await expect(again.advance(stop.signal)).resolves.toMatchObject({ status: 'needs_input' });
  again.post({ type: 'answer', text: 'retry' });
  const working = again.advance(stop.signal);
  try {
    await vi.waitFor(() => expect(at.printed).toContain('Waiting for quota. Resume can refresh the crew.'), { timeout: 5000 });
    const { revision } = readSettings(at.home);
    saveSettings(at.home, { revision, enabled: true, profiles: { standard: profile({ staffing: 'self' }) } });
    again.post({ type: 'brief', brief: at.read('brief.md'), link: { ...link, attempt: 2 } });
    await expect(Promise.race([working, new Promise(resolve => setTimeout(resolve, 20_000, 'the brief was never taken'))])).resolves.toMatchObject({ status: 'needs_input' });
    // The new agent has no limit, so the driver goes on at once and asks nobody.
    expect(again.parkedQuotaDelay()).toBe(0);
    await expect(again.advance(stop.signal)).resolves.toEqual({ status: 'complete' });
    expect(builders()).toEqual([['m1', 'claude', expect.stringMatching(/idle|waiting/)]]);
    expect(outcomes('m1')).toEqual(['usage_limit', 'ok']);
  } finally {
    stop.abort();
    await Promise.allSettled([working]);
  }
}, 40_000);

it('lets the new agent take the place of an exhausted failed builder on Resume', async () => {
  setup({ members: [AGY], reporter: 'quick' });
  writeFileSync(path.join(at.folder.root, 'bin', 'agy'), '#!/bin/sh\ncat > /dev/null\nexit 3\n');
  const crew = await begin();
  await expect(crew.advance(AbortSignal.timeout(20_000))).resolves.toMatchObject({ status: 'needs_input' });
  expect(builders()).toEqual([['m1', 'agy', 'failed']]);
  const { revision } = readSettings(at.home);
  saveSettings(at.home, { revision, enabled: true, profiles: { standard: profile({ staffing: 'self' }) } });
  crew.post({ type: 'brief', brief: at.read('brief.md') });
  await expect(crew.advance(AbortSignal.timeout(20_000))).resolves.toEqual({ status: 'complete' });
  expect(outcomes('m1')).toEqual(['failed', 'failed', 'ok']);
}, 45_000);
