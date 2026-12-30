import { afterEach, expect, it } from 'vitest';
import { scriptedRun } from '../test-support/board.js';
import { readRows } from '../src/board/rows.js';
import * as origin from '../src/turn-origin.js';

const id = '0c9e4b1a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const link = { workflowRunId: id, stepIndex: 2, attempt: 3 };
const config = { provider: 'claude', model: 'opus', effort: null };
const header = 'CodeDeck workflow attempt: run-' + id + '-2-3';
const brief = 'Build\n' + header;
const plugins = 'CodeDeck workflow plugins off: ';
let run;
afterEach(() => run?.close());

it('accepts only the outer frame and keeps a standalone brief unlinked', () => {
  expect(origin.parseBrief(header + '\n' + brief)).toEqual({ link, brief });
  expect(origin.parseBrief(brief)).toEqual({ link: null, brief });
});
it('separates the workflow plugin list from the brief only in the host frame', () => {
  const agentPluginsOff = ['remember@claude-plugins-official', 'a.b_2@Hub'];
  const quoted = plugins + '[]\n' + brief;
  expect(origin.parseBrief(header + '\r\n' + plugins + JSON.stringify(agentPluginsOff) + '\r\n' + quoted))
    .toEqual({ link, agentPluginsOff, brief: quoted });
  expect(origin.parseBrief(quoted)).toEqual({ link: null, brief: quoted });
  expect(origin.parseBrief(header + '\n' + quoted)).toEqual({ link, agentPluginsOff: [], brief });
});
it.each(['', 'oops', 'null', '{}', '[null]', '[1]', '["bad"]', '["-a@b"]', '["a@b","a@b"]',
  JSON.stringify(['a'.repeat(101) + '@b']), JSON.stringify(Array.from({ length: 21 }, (_, i) => i + '@b'))])
('rejects malformed workflow plugin metadata %#', raw => {
  expect(() => origin.parseBrief(header + '\n' + plugins + raw + '\n' + brief)).toThrow(/plugin/i);
});
it('requires a brief after workflow plugin metadata', () => {
  for (const tail of ['[]', '[]\n ']) {
    expect(() => origin.parseBrief(header + '\n' + plugins + tail)).toThrow(/plugin|brief/i);
  }
});
it.each([null, '', header, header + '\n ', header + '-4\nx', header.replace(id, 'abc') + '\nx',
  header.replace('-2-3', '-33-1') + '\nx', header.replace('-2-3', '-1-0') + '\nx',
  header.replace('-2-3', '-1-99999999999999999') + '\nx'])('rejects malformed workflow frames %j', value => {
  expect(() => origin.parseBrief(value)).toThrow(/workflow|brief/i);
});
it.each([['workflowRunId', 'abc'], ['workflowRunId', null], ['stepIndex', -1], ['stepIndex', 1.5],
  ['stepIndex', 33], ['attempt', null], ['attempt', 0], ['attempt', Number.MAX_SAFE_INTEGER + 1],
  ['provider', null], ['provider', 'bad'], ['model', undefined], ['model', 'a b'], ['effort', 'maximal'],
  ['effort', undefined], ['extra', true]])('validates origin %s', (field, value) => {
  expect(() => origin.checkedOrigin({ ...link, ...config, [field]: value })).toThrow(/origin/);
});
it('requires an origin object and a complete workflow identity or three explicit nulls', () => {
  expect(() => origin.checkedLink(null)).toThrow(/three workflow fields/);
  expect(() => origin.checkedLink({ ...link, team: 'extra' })).toThrow(/three workflow fields/);
  expect(() => origin.checkedOrigin(null)).toThrow(/origin/);
  expect(() => origin.checkedOrigin({ ...link, ...config, stepIndex: null })).toThrow(/stepIndex/);
  expect(() => origin.checkedOrigin({ ...config, workflowRunId: null, attempt: null, stepIndex: 0 })).toThrow(/stepIndex/);
  expect(() => origin.checkedOrigin({ ...config, workflowRunId: null, stepIndex: null, attempt: 1 })).toThrow(/attempt/);
});
it('pins the model and the actual attempt to each turn, even in a continued round', () => {
  run = scriptedRun();
  const first = run.board.startTurn(run.runId, 'm1', link);
  run.board.startTurn(run.runId, 'm2', { ...link, attempt: 4 });
  run.board.endTurn(run.runId, 'm1', first, {
    outcome: 'ok', exitCode: 0, tokens: null, costUsd: null, conversationId: null, totals: { tokens: false, cost: false },
  });
  run.board.startTurn(run.runId, 'm1', null);
  expect(readRows(run.db, 'events', { kind: 'turn_origin' }).map(({subject,detail}) => [subject, JSON.parse(detail)]))
    .toEqual([['1:m1:1', { ...link, ...config }], ['1:m2:1', { ...link, ...config, attempt: 4 }],
      ['1:m1:2', { ...config, workflowRunId: null, stepIndex: null, attempt: null }]]);
});
it('rejects an invalid identity without leaving behind a turn or a partial event', () => {
  run = scriptedRun();
  expect(() => run.board.startTurn(run.runId, 'm1', { ...link, attempt: -2 })).toThrow(/attempt/);
  expect(readRows(run.db, 'turns')).toEqual([]);
  expect(readRows(run.db, 'events', { kind: 'turn_origin' })).toEqual([]);
});
