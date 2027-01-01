import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCommand, validateEstimateEntry } from '../src/service/protocol.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { crew } from '../test-support/client.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';
import { estimate } from '../test-support/staffing.js';

const plan = {
  scope: 'phase', reason: 'Separate files',
  pieces: ['api', 'web'].map((key, i) => ({ key, title: key, goal: 'Build', covers: ['T' + (i + 1)], paths: [key] })),
};
const times = estimate({ P1: 10, P2: 8 }, { exclusive: [{ resource: 'test runner', pieces: ['P1', 'P2'] }] });
const assignment = { config: 'ash', reason: 'Independent work', handoff: 'Implement the page' };

it('validates a bounded serialReason on the plan command', () => {
  const read = serialReason => readCommand('plan.add', { ...plan, serialReason });
  expect(read('The files are generated together')).toMatchObject({ args: { serialReason: 'The files are generated together' } });
  for (const bad of [null, 0, ' ', 'x'.repeat(501), 'x\0y']) expect(() => read(bad)).toThrow(/serialReason/);
});

describe.each(['plan.add', 'estimate'])('%s staffing', command => {
  const inPlan = command === 'plan.add';
  const prefix = inPlan ? 'staffing[0].' : '';
  const item = { ...assignment, piece: inPlan ? 'web' : 'P2' };
  const entry = { ...item, estimate: times };
  const read = value => readCommand(command, inPlan ? { ...plan, staffing: [value] } : value);
  const invalid = (value, field) => {
    expect(() => read(value)).toThrow(prefix + field);
    expect(() => validateEstimateEntry(value, 'offer', inPlan)).toThrow('offer.' + field);
  };

  it.each([{ estimate: times }, { estimate: times, abstain: false }, { abstain: true }, { abstain: true, estimate: null }])(
    'takes an estimate or explicit abstention %#', choice => {
      const value = { ...item, ...choice };
      expect(read(value)).toMatchObject({
        run: inPlan ? 'planAdd' : 'submitEstimate', args: inPlan ? { staffing: [value] } : value,
      });
      expect(validateEstimateEntry(value, 'offer', inPlan)).toEqual(value);
    });

  it.each(['piece', 'config', 'reason', 'handoff', 'estimate'])('refuses a missing or null %s', field => {
    const { [field]: removed, ...rest } = entry;
    invalid(rest, field);
    invalid({ ...entry, [field]: null }, field);
  });

  it.each([
    ['piece', inPlan ? 'P2' : 'web'], ['piece', ''], ['config', 'bad name'], ['config', 'a'.repeat(33)],
    ['reason', ' '], ['reason', 'r'.repeat(501)], ['handoff', ''], ['handoff', 'h'.repeat(2001)],
    ['abstain', null], ['abstain', 'false'], ['estimate', {}], ['extra', 1],
  ])('refuses invalid %s (#%#)', (field, value) => invalid({ ...entry, [field]: value }, field));

  it('requires exactly one choice', () => {
    invalid({ ...item, abstain: false }, 'estimate');
    invalid({ ...item, abstain: false, estimate: null }, 'estimate');
    invalid({ ...entry, abstain: true }, 'estimate');
  });

  it.each([
    ...Object.keys(times), 'basis.kind', 'basis.evidence', 'work[0].piece', 'work[0].ms',
    'exclusive[0].resource', 'exclusive[0].pieces', 'exclusive[0].pieces[0]',
  ])('refuses invalid estimate.%s at the right entry', field => {
    const value = structuredClone(entry);
    const parts = field.split(/[.\[\]]/).filter(Boolean);
    const name = parts.pop();
    parts.reduce((parent, part) => parent[part], value.estimate)[name] = null;
    invalid(value, 'estimate.' + field);
  });
});

it('keeps older plans valid and checks the staffing list before dispatch', () => {
  expect(readCommand('plan.add', plan).run).toBe('planAdd');
  expect(readCommand('plan.add', { ...plan, staffing: [] }).args.staffing).toEqual([]);
  for (const staffing of [null, {}, 'bad', Array(31).fill({ ...assignment, piece: 'web', abstain: true })]) {
    expect(() => readCommand('plan.add', { ...plan, staffing })).toThrow('staffing: must be a list');
  }
  for (const value of [null, [], 'bad']) {
    expect(() => readCommand('plan.add', { ...plan, staffing: [value] })).toThrow('staffing[0]: must be an object');
    expect(() => validateEstimateEntry(value)).toThrow('estimate');
  }
});

it('crew estimate needs --file and forwards validated entries to submitEstimate as the member', async () => {
  const folder = temporaryFolder();
  const runId = '00000000-0000-4000-8000-000000000070';
  const socketPath = socketPathFor(folder.root, runId);
  const env = { CREW_SOCKET: socketPath, CREW_TOKEN: 'a'.repeat(64) };
  const calls = [];
  const server = createCrewServer({ runId, socketPath, board: {
    memberOfToken: () => 'm1',
    submitEstimate: (who, args) => { calls.push({ who, args }); return { revision: 1 }; },
  } });
  try {
    await server.listen();
    const args = { ...assignment, piece: 'P2', abstain: true };
    writeFiles(folder.root, { 'offer.json': JSON.stringify(args), 'both.json': JSON.stringify({ ...args, estimate: times }) });
    const send = file => crew(env, ['estimate', '--file', path.join(folder.root, file)]);
    expect(await crew(env, ['estimate'])).toMatchObject({ code: 2, stderr: expect.stringContaining('estimate needs --file') });
    expect(await send('both.json')).toMatchObject({ code: 2, stderr: expect.stringContaining('estimate:') });
    expect(await send('offer.json')).toMatchObject({ code: 0, result: { revision: 1 } });
    expect(calls).toEqual([{ who: { runId, memberId: 'm1' }, args }]);
  } finally {
    await server.close();
    folder.remove();
  }
});
