import { beforeEach, expect, it } from 'vitest';
import { AGENT_ID, DRIVER_ID, TARGET, blockedRow, driverBackend, driverRow, stoppedRow } from './driverFixture.js';

let backend;
const message = 'Continue?\n\nWhy it matters\nNeeds approval.\n\nRecommendation\nStay local.';
const post = (path, body) => backend.fetch('/api/terminal-drivers' + path, { method: 'POST', body: JSON.stringify(body) });
const answer = (over = {}) => post(`/${DRIVER_ID}/replies`, { seq: 3, answer: 'Stay local', ...over });
beforeEach(() => { backend = driverBackend(); });

it.each([
  ['deleted', () => { backend.agents = []; }, {}, 400, 'agentId'],
  ['ineligible', () => { backend.agents[0].launchCommand = 'bash'; }, {}, 400, 'agentId'],
  ['effort', () => {}, { effort: 'max' }, 400, 'effort'],
  ['revision', () => {}, { agentRevision: 1 }, 409],
  ['cap', () => {}, { promptCap: 5 }, 409],
  ['objective', () => {}, { objective: 'password=invented' }, 400, 'objective'],
  ['malformed', () => {}, { target: null }, 400, 'target'],
])('matches the Start refusal for %s', async (_title, arrange, over, status, field) => {
  arrange();
  const response = await post('', { sessionId: 'demo-1', objective: 'Review', agentId: AGENT_ID, effort: 'high', agentRevision: 3, promptCap: 15, target: TARGET, ...over });
  expect(response.status).toBe(status);
  if (field) expect((await response.json()).errors[0].field).toBe(field);
  expect(backend.drivers).toEqual([]);
});

it.each([[{ seq: 0 }, 400], [{ answer: null }, 400], [{ answer: 'password=invented' }, 400], [{ seq: 2 }, 409]])('keeps the question open after %j', async (over, status) => {
  backend.drivers = [blockedRow({ message })];
  expect((await answer(over)).status).toBe(status);
  expect(backend.find(DRIVER_ID).questionSeq).toBe(3);
});

it.each([driverRow(), stoppedRow(), blockedRow(), blockedRow({ message, currentTerminal: false })])('refuses non-replyable row %#', async row => {
  backend.drivers = [row];
  expect((await answer()).status).toBe(409);
});

it('acknowledges one reply, retaining history across an identical follow-up', async () => {
  backend.drivers = [blockedRow({ message })];
  expect(await (await answer()).json()).toEqual({ driverId: DRIVER_ID, seq: 3 });
  expect(backend.find(DRIVER_ID)).toMatchObject({ activity: 'waiting_for_agent', questionSeq: null, message: null });
  expect((await answer()).status).toBe(409);
  backend.block(DRIVER_ID, message);
  expect(backend.find(DRIVER_ID).questionSeq).toBe(4);
  expect((await answer()).status).toBe(409);
  expect(await (await answer({ seq: 4 })).json()).toEqual({ driverId: DRIVER_ID, seq: 4 });
  const history = await backend.fetch(`/api/terminal-drivers/${DRIVER_ID}/turns`);
  expect((await history.json()).data.map(turn => turn.seq)).toEqual([1, 2, 3, 4]);
});
