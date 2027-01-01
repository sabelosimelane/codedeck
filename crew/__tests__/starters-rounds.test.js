/** Who starts, in whole rounds of the crew program: the agents take turns. Agents are scripted, names invented. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createServices } from '../src/services/stack.js';
import { readSettings, saveSettings } from '../src/settings.js';
import { profile } from '../test-support/profile.js';
import { BRIEF, project, TWO_PHASES } from '../test-support/project.js';
import { writeFiles } from '../test-support/repo.js';

const agent = (name, model, more = {}) => ({ name, provider: 'claude', model, effort: null, count: 1, ...more });
const three = [agent('ash', 'opus'), agent('birch', 'sonnet'), agent('cedar', 'haiku')];
const [W1, W2, W3] = [1, 2, 3].map(n => `${String(n).repeat(8)}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`);
const linkOf = (workflowRunId, attempt = 1) => ({ workflowRunId, stepIndex: 1, attempt });
const ADAPTIVE = { autoChecks: true, adaptive: { intent: 'deliver' } };
const FILE = '.codedeck/runs/1234abcd/obligations.json';
const hash = text => createHash('sha256').update(text).digest('hex');

let at;
afterEach(async () => { await at?.remove(); at = null; });

const profiles = (members, more = {}) => ({
  standard: profile({ staffing: 'self', reporter: members[0].name, members, limits: { ...profile().limits, active: 2, total: 3 }, ...more }),
});
function setup({ members = three, more = {}, ...options } = {}) {
  at = project({ staffing: 'self', ...options });
  // A workflow asks for the tests of each piece, and an automatic crew for a test command.
  at.env.STANDIN_FOCUSED = '1';
  writeFiles(at.worktree, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  writeFiles(at.home, { 'profiles.json': JSON.stringify({ version: 1, profiles: profiles(members, more) }) });
}
/** What the owner does in Settings while the crew stands there. */
const change = members => saveSettings(at.home, { enabled: true, profiles: profiles(members), revision: readSettings(at.home).revision });
/** What was asked of an adaptive run, as CodeDeck pins it. */
function request(text = 'Build the export') {
  const contents = `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: [
    { id: 'O1', text, occurrence: 1, phase: null, source: { path: 'request', digest: hash(text), line: 1, section: null } },
  ] })}\n`;
  writeFiles(at.worktree, { [FILE]: contents });
  return `Work on this request.\nOBLIGATIONS ${FILE} sha256=${hash(contents)}\n`;
}
/** These numbers, one after the other; more draws than numbers fail the test. */
const numbers = (...left) => () => {
  if (left.length === 0) throw new Error('nobody else was to be drawn');
  return left.shift();
};
const send = async (crew, brief, link) => {
  crew.post({ type: 'brief', brief, ...(link && { link }) });
  return crew.advance();
};
const builders = (from = 0) => at.turns().slice(from).filter(turn => turn.member !== 'reporter');
const models = from => [...new Set(builders(from).map(turn => turn.argv[turn.argv.indexOf('--model') + 1]))];
const starts = () => at.rows('events').filter(event => event.kind === 'starter').map(event => JSON.parse(event.detail));
const said = () => at.printed.filter(line => /starts this run|goes on with this run/.test(line));

describe('a run', () => {
  it('is started by the agent that was drawn, which builds it alone when no peer is needed', async () => {
    setup({ mode: 'adaptive', plan: '## Phase 1: Old\n- [x] Done\n' });
    const brief = request();
    const crew = await at.crew({ ...ADAPTIVE, random: numbers(0.5) });
    expect(await send(crew, brief, linkOf(W1))).toEqual({ status: 'complete' });
    expect(models()).toEqual(['sonnet']);
    expect(at.rows('members').find(member => member.id === 'm1').config.name).toBe('birch');
    expect(starts()).toEqual([{ version: 1, workflowRunId: W1, rotation: 1, reason: 'turn', agent: { name: 'birch', provider: 'claude', model: 'sonnet', effort: null } }]);
    expect(said()).toEqual(['birch starts this run: its turn in rotation 1.']);
  }, 60_000);

  it('is staffed from its starter on: the others follow in the saved order', async () => {
    setup({ mode: 'paired-build', plan: '## Phase 1: Form\n- [ ] Add one input\n' });
    const crew = await at.crew({ autoChecks: true, random: numbers(0.9) });
    expect(await send(crew, BRIEF)).toEqual({ status: 'complete' });
    expect(at.rows('members').filter(member => member.id !== 'reporter').map(member => member.config.name)).toEqual(['cedar', 'ash']);
  }, 60_000);

  it('gives the places of a fixed line-up from its starter on', async () => {
    setup({ members: [agent('ash', 'opus', { count: 2 }), three[1]], more: { staffing: 'fixed' } });
    const crew = await at.crew({ random: numbers(0.5) });
    expect(await send(crew, BRIEF)).toEqual({ status: 'complete' });
    expect(at.rows('members').find(member => member.id === 'm1').config.name).toBe('birch');
    expect(at.rows('crew_runs')[0].profile.members.map(member => member.name)).toEqual(['birch', 'ash']);
  }, 60_000);

  it('says nothing about turns where one agent does everything', async () => {
    setup({ members: [three[0]], more: { limits: { ...profile().limits, active: 1, total: 1 } } });
    const crew = await at.crew({ random: numbers(0) });
    expect(await send(crew, BRIEF)).toEqual({ status: 'complete' });
    expect(said()).toEqual([]);
    expect(starts()).toHaveLength(1);
  }, 60_000);

  it('keeps its starter in later rounds and in another program', async () => {
    setup({ plan: TWO_PHASES });
    const first = await at.crew({ random: numbers(0.5) });
    expect(await send(first, BRIEF, linkOf(W1))).toEqual({ status: 'continue' });
    await first.close();
    const before = at.turns().length;
    const second = await at.crew({ random: numbers() });
    expect(await send(second, BRIEF, linkOf(W1, 2))).toEqual({ status: 'complete' });
    expect(builders(before).length).toBeGreaterThan(0);
    expect(models()).toEqual(['sonnet']);
    expect(starts()).toHaveLength(1);
    expect(said()).toHaveLength(1);
  }, 120_000);

  it('uses one turn when it had to be begun twice', async () => {
    setup();
    const services = createServices({ home: at.home });
    let refusals = 1;
    const start = async (worktree, options) => {
      if (refusals > 0) {
        refusals -= 1;
        throw new Error('the port is taken');
      }
      return services.start(worktree, options);
    };
    const crew = await at.crew({ random: numbers(0.5), services: { ...services, start } });
    await expect(send(crew, BRIEF, linkOf(W1))).rejects.toThrow('the port is taken');
    crew.post({ type: 'answer', text: 'try again' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(models()).toEqual(['sonnet']);
    expect(starts().map(start => start.reason)).toEqual(['turn', 'kept']);
    expect(said().at(-1)).toBe('birch goes on with this run, which it started.');
  }, 60_000);
});

describe('the next workflow run in the same terminal', () => {
  it('has a starter of its own', async () => {
    setup({ plan: TWO_PHASES });
    const crew = await at.crew({ random: numbers(0.5, 0.9) });
    expect(await send(crew, BRIEF, linkOf(W1))).toEqual({ status: 'continue' });
    const before = at.turns().length;
    expect(await send(crew, BRIEF, linkOf(W2))).toEqual({ status: 'complete' });
    expect(models(before)).toEqual(['haiku']);
    expect(at.rows('crew_runs')).toHaveLength(1);
    expect(starts().map(start => [start.workflowRunId, start.agent.name, start.rotation, start.reason])).toEqual([[W1, 'birch', 1, 'turn'], [W2, 'cedar', 1, 'turn']]);
    expect(said()).toHaveLength(2);
  }, 120_000);

  it('refreshes the saved lineup next round without spending another starter turn', async () => {
    setup({ mode: 'adaptive', plan: '## Phase 1: Old\n- [x] Done\n' });
    const crew = await at.crew({ ...ADAPTIVE, random: numbers(0.5, 0.5) });
    expect(await send(crew, request(), linkOf(W1))).toEqual({ status: 'complete' });
    change([three[0], agent('birch', 'fable'), three[2]]);
    let before = at.turns().length;
    expect(await send(crew, request('Build the filter'), linkOf(W1, 2))).toEqual({ status: 'complete' });
    expect(models(before)).toEqual(['fable']);
    expect(at.rows('members').find(row => row.id === 'reporter').config.model).toBe('opus');
    before = at.turns().length;
    expect(await send(crew, request('Build the menu'), linkOf(W3))).toEqual({ status: 'complete' });
    // Three can start: the one that took birch's place has not had its turn.
    expect(models(before)).toEqual(['fable']);
    expect(starts().map(start => start.agent.model)).toEqual(['sonnet', 'fable']);
  }, 120_000);
});

it.each([[0.5], [null]])('refuses to open with random=%s', async random => {
  setup();
  await expect(at.crew({ random })).rejects.toThrow('openCrew: random must be a function');
});
