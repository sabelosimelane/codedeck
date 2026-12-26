import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parse } from 'acorn';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';
import { CLIENT, crew, raw, request } from '../test-support/client.js';

let run;
let server;
let socketPath;
let internal;
beforeEach(async () => {
  run = scriptedRun();
  socketPath = socketPathFor(run.home, run.runId);
  internal = [];
  server = createCrewServer({ board: run.board, runId: run.runId, socketPath, onError: error => internal.push(error) });
  await server.listen();
});
afterEach(async () => {
  await server.close();
  run.close();
});

const token = index => run.members[index].token;
const env = index => ({ CREW_SOCKET: socketPath, CREW_TOKEN: token(index) });
const send = (command, args, index = 0) => request(socketPath, token(index), command, args);
const writePlan = (pieces, more = {}) => {
  const file = path.join(run.folder.root, 'plan.json');
  writeFileSync(file, JSON.stringify({ scope: 'phase', reason: 'as the brief asks', pieces, ...more }));
  return file;
};
const two = () => [planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])];
const split = async (pieces = two()) => {
  await send('claim', { id: 'P0' });
  return send('plan.add', { scope: 'phase', reason: 'as the brief asks', pieces });
};

describe('scripted members over the socket', () => {
  it('split a phase, claim without overlap and share notes', async () => {
    expect((await crew(env(0), ['brief'])).result.brief).toContain('docs/todo.md');
    expect((await crew(env(0), ['claim', 'P0'])).code).toBe(0);
    const added = await crew(env(0), ['plan', 'add', '--file', writePlan(two())]);
    expect([added.code, added.result.pieces]).toEqual([0, { form: 'P1', check: 'P2' }]);
    expect((await crew(env(0), ['claim', 'P1'])).result.claimed_by).toBe('m1');
    expect((await crew(env(1), ['claim', 'P2'])).result.claimed_by).toBe('m2');
    await crew(env(0), ['note', 'add', '--kind', 'interface', '--body', 'The form posts to /login', '--paths', 'src/form/,src/check/']);
    const found = await crew(env(1), ['note', 'search', 'login']);
    expect(found.result.items).toEqual([expect.objectContaining({ id: 'N1', author: 'm1', paths: ['src/form/', 'src/check/'] })]);
    await crew(env(0), ['say', 'all', 'Form is under way']);
    expect((await crew(env(1), ['inbox'])).result.items[0]).toMatchObject({ from: 'm1', text: 'Form is under way' });
    expect((await crew(env(1), ['status'])).result).toMatchObject({ you: 'm2', holds: { id: 'P2' } });
  });

  it('accept merge dependencies as plan keys, piece IDs and explicit empty lists', async () => {
    const [form, check] = two();
    expect((await split([form, { ...check, merge_after: ['form'] }])).code).toBe(0);
    expect((await send('piece.show', { id: 'P2' })).result.merge_after).toEqual(['P1']);
    const added = await crew(env(0), ['piece', 'add', '--title', 'More', '--goal', 'Build', '--covers', 'T1', '--paths', 'docs/', '--merge-after', 'P1,P2']);
    expect(added.result).toMatchObject({ depends_on: [], merge_after: ['P1', 'P2'] });
    expect((await crew(env(0), ['piece', 'amend', 'P3', '--merge-after', ''])).result.merge_after).toEqual([]);
  });

  it('reach every other command', async () => {
    await split();
    const added = await crew(env(0), ['piece', 'add', '--title', 'More', '--goal', 'Do more', '--covers', 'T1', '--paths', 'docs/', '--depends-on', 'P1,P2']);
    expect(added.result).toMatchObject({ id: 'P3', depends_on: ['P1', 'P2'] });
    expect((await crew(env(0), ['piece', 'amend', 'P3', '--depends-on', '', '--paths', 'doc/'])).result).toMatchObject({ depends_on: [], paths: ['doc/'] });
    expect((await crew(env(0), ['piece', 'drop', 'P3'])).result.status).toBe('dropped');
    expect((await crew(env(0), ['piece', 'show', 'P1'])).result.title).toBe('Piece form');
    expect((await crew(env(0), ['claim', 'P1'])).code).toBe(0);
    expect((await crew(env(0), ['release', '--reason', 'waiting for the schema'])).result.status).toBe('open');
    await crew(env(0), ['note', 'add', '--kind', 'fact', '--body', 'one']);
    expect((await crew(env(0), ['note', 'edit', 'N1', '--body', 'two', '--kind', 'failure'])).result).toMatchObject({ body: 'two', kind: 'failure' });
    expect((await crew(env(0), ['note', 'confirm', 'N1'])).code).toBe(0);
    expect((await crew(env(0), ['note', 'delete', 'N1'])).result.deleted).toBe(true);
    expect((await crew(env(0), ['wait'])).result.waiting).toBe(true);
  });

  it('claim one piece at once: one succeeds, one is refused', async () => {
    await split();
    for (const id of ['P1', 'P2']) {
      const both = await Promise.all([crew(env(0), ['claim', id]), crew(env(1), ['claim', id])]);
      expect(both.map(one => one.code).sort()).toEqual([0, 3]);
      expect(both.find(one => one.code === 3).stderr).toContain(`${id} is claimed by`);
      await Promise.all([send('release', { reason: 'next' }, 0), send('release', { reason: 'next' }, 1)]);
    }
  });

  it('are told which piece is in the way of a claim', async () => {
    await split([planned('a', ['T1'], ['src/']), planned('b', ['T2'], ['src/x.js']), planned('c', ['T2'], ['docs/'], ['a'])]);
    await crew(env(0), ['claim', 'P1']);
    expect((await crew(env(1), ['claim', 'P2'])).stderr).toMatch(/overlap those of P1 \(claimed by m1\)/);
    expect((await crew(env(1), ['claim', 'P3'])).stderr).toMatch(/P3 waits for P1/);
  });

  it('have a plan that leaves a unit uncovered or has a cycle refused whole', async () => {
    await send('claim', { id: 'P0' });
    const before = dump(run.db);
    const uncovered = await crew(env(0), ['plan', 'add', '--file', writePlan([planned('a', ['T1'], ['a'])])]);
    const cycle = await crew(env(0), ['plan', 'add', '--file', writePlan([planned('a', ['T1'], ['a'], ['b']), planned('b', ['T2'], ['b'], ['a'])])]);
    expect([uncovered.code, cycle.code]).toEqual([3, 3]);
    expect(uncovered.stderr).toContain('T2');
    expect(cycle.stderr).toContain('cycle');
    expect(dump(run.db)).toEqual(before);
  });

  it('see a note marked possibly outdated once a merged change touches its files', async () => {
    await split();
    await send('note.add', { kind: 'fact', body: 'Two fields', paths: ['src/form/'] });
    await send('claim', { id: 'P1' });
    run.board.merged(run.runId, { piece: 'P1', submitted: '1'.repeat(40), changes: [], changedFiles: ['src/form/a.js'], commit: 'c'.repeat(40), summary: 'built' });
    expect((await crew(env(1), ['note', 'search'])).result.items[0].possibly_outdated_by).toBe('P1');
  });

  it('get long lists a page at a time', async () => {
    await split();
    for (let n = 1; n <= 22; n += 1) await send('note.add', { kind: 'fact', body: `Note ${n}` });
    for (let n = 1; n <= 22; n += 1) await send('say', { to: 'm2', text: `Message ${n}` });
    expect((await crew(env(0), ['note', 'search'])).result).toMatchObject({ total: 22, page: 1, size: 20 });
    expect((await crew(env(0), ['note', 'search', '--page', '2'])).result.items.map(note => note.id)).toEqual(['N2', 'N1']);
    expect((await crew(env(1), ['inbox', '--page', '2', '--size', '10'])).result.items[0].text).toBe('Message 12');
    expect((await crew(env(0), ['piece', 'list', '--size', '2', '--page', '2'])).result).toMatchObject({ total: 3, items: [{ id: 'P2' }] });
    expect((await crew(env(0), ['piece', 'list', '--size', '101'])).code).toBe(2);
  });
});

describe('exit codes and refusals', () => {
  it('are 2 for a request that is not understood, saying how to succeed', async () => {
    for (const args of [['fly'], ['claim'], ['claim', 'P1', 'extra'], ['claim', 'one'], ['claim', 'P1', '--force'], ['plan', 'add'],
      ['plan', 'add', '--file', '/nowhere.json'], ['note', 'add', '--kind'], ['report']]) {
      const done = await crew(env(0), args);
      expect([args, done.code, done.stderr.length > 10]).toEqual([args, 2, true]);
    }
  });

  it('are 4 when no crew is running', async () => {
    expect((await crew({}, ['status'])).code).toBe(4);
    expect((await crew({ ...env(0), CREW_SOCKET: `${socketPath}.none` }, ['status'])).code).toBe(4);
    await server.close();
    expect((await crew(env(0), ['status'])).code).toBe(4);
  });

  it('are 5 for an internal error, naming the row and not the value', async () => {
    run.db.prepare("UPDATE units SET done = 'zz-planted' WHERE id = 'T1'").run();
    const done = await crew(env(0), ['status']);
    expect([done.code, done.stderr]).toEqual([5, expect.stringContaining('units row 1: done')]);
    expect(done.stderr).not.toContain('zz-planted');
    expect(internal).toHaveLength(1);
  });

  it('are 3 for a retired token and for one that was never issued', async () => {
    run.board.endMember(run.runId, 'm2', 'retired');
    const retired = await crew(env(1), ['status']);
    const unknown = await crew({ ...env(0), CREW_TOKEN: 'f'.repeat(64) }, ['status']);
    expect([retired.code, unknown.code]).toEqual([3, 3]);
    expect(retired.stderr).not.toContain(token(1));
    expect((await crew(env(0), ['status'])).code).toBe(0);
  });

  it.each([
    ['not JSON', () => 'hello\n', /JSON/],
    ['not an object', () => '[1]\n', /object/],
    ['an unknown envelope field', () => `${JSON.stringify({ token: token(0), command: 'status', args: {}, extra: 1 })}\n`, /extra: unknown field/],
    ['no token', () => `${JSON.stringify({ command: 'status', args: {} })}\n`, /token/],
    ['an unknown command', () => `${JSON.stringify({ token: token(0), command: 'fly', args: {} })}\n`, /command/],
    ['args that are not an object', () => `${JSON.stringify({ token: token(0), command: 'status', args: 4 })}\n`, /args/],
    ['over 64 KiB', () => `${JSON.stringify({ token: token(0), command: 'say', args: { to: 'm2', text: 'x'.repeat(70_000) } })}\n`, /64 KiB/],
    ['over 64 KiB without an end', () => 'x'.repeat(70_000), /64 KiB/],
  ])('refuse a request that is %s, and the board goes on', async (_, bytes, message) => {
    const reply = await raw(socketPath, bytes());
    expect(reply.code).toBe(2);
    expect([reply.error, ...(reply.problems ?? [])].join(' ')).toMatch(message);
    expect((await send('status')).code).toBe(0);
  });

  it('takes a request of just under 64 KiB', async () => {
    const reply = await raw(socketPath, `${JSON.stringify({ token: token(0), command: 'status', args: {} }).padEnd(65_535)}\n`);
    expect(reply.code).toBe(0);
  });

  it('serves others while a client stays silent', async () => {
    const silent = net.connect(socketPath);
    await new Promise(resolve => silent.once('connect', resolve));
    silent.write('{"token":');
    expect((await send('status')).code).toBe(0);
    silent.destroy();
  });

  it('takes finish and update to the merge queue, and serves others while a merge runs', async () => {
    let started;
    let open;
    const running = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { open = resolve; });
    const merging = {
      memberOfToken: () => 'm1',
      finish: async (who, args) => { started(); await gate; return { ...args, by: who.memberId }; },
      update: () => ({ updated: false, conflicts: [] }),
      check: async () => ({ passed: true }),
      brief: () => ({ brief: 'x' }),
    };
    const other = createCrewServer({ board: merging, runId: run.runId, socketPath: `${socketPath}3` });
    await other.listen();
    const client = { CREW_SOCKET: `${socketPath}3`, CREW_TOKEN: token(0) };
    const finishing = crew(client, ['finish', '--summary', 'the form']);
    await running;
    expect((await crew(client, ['brief'])).code).toBe(0);
    expect((await crew(client, ['update'])).result).toEqual({ updated: false, conflicts: [] });
    expect((await crew(client, ['check'])).result).toEqual({ passed: true });
    open();
    expect((await finishing).result).toEqual({ summary: 'the form', by: 'm1' });
    await other.close();
  });

  it('handles requests one at a time in the order they arrive, also when one takes a while', async () => {
    const order = [];
    let started;
    let open;
    const running = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { open = resolve; });
    const slow = {
      memberOfToken: () => 'm1',
      status: async () => { order.push('first starts'); started(); await gate; order.push('first ends'); return {}; },
      brief: () => { order.push('second'); return {}; },
    };
    const other = createCrewServer({ board: slow, runId: run.runId, socketPath: `${socketPath}2` });
    await other.listen();
    const first = request(`${socketPath}2`, token(0), 'status');
    await running;
    const second = request(`${socketPath}2`, token(0), 'brief');
    // Long enough for the second request to arrive whole while the first is still at work.
    await new Promise(resolve => setTimeout(resolve, 100));
    open();
    await Promise.all([first, second]);
    await other.close();
    expect(order).toEqual(['first starts', 'first ends', 'second']);
  });
});

// Written from Spec §8.2 and §9.3, not from the service's own table of fields.
const piece = { title: 'T', goal: 'G', covers: ['T1'], paths: ['a'], depends_on: [], merge_after: [] };
const COMMANDS = {
  status: {}, brief: {}, wait: {},
  'plan.add': { scope: 'phase', reason: 'why', pieces: [{ key: 'a', ...piece }] },
  'piece.add': piece,
  'piece.amend': { id: 'P1', ...piece },
  'piece.drop': { id: 'P1' },
  'piece.list': { page: 1, size: 20 },
  'piece.show': { id: 'P1' },
  claim: { id: 'P1' },
  release: { reason: 'why' },
  'note.add': { kind: 'fact', body: 'b', paths: ['a'] },
  'note.edit': { id: 'N1', kind: 'fact', body: 'b', paths: ['a'] },
  'note.delete': { id: 'N1' },
  'note.confirm': { id: 'N1' },
  'note.search': { text: 'x', page: 1, size: 20 },
  say: { to: 'm2', text: 'x' },
  inbox: { page: 1, size: 20 },
  finish: { summary: 'built' },
  update: {},
  check: {},
  'ask-owner': { question: 'Which?', recommended: '(a) it is complete', options: ['one', 'two'] },
  report: { status: 'complete', summary: 'checked' },
  recruit: { config: 'builder', reason: 'why', piece: 'P1', handoff: 'start with the form' },
  wake: { id: 'm2', text: 'x' },
  retire: { id: 'm2', reason: 'why' },
};
const BAD_VALUES = {
  scope: ['all', 7], reason: ['', 'x'.repeat(501), 7], pieces: ['a', {}], key: ['A B', '', 'x'.repeat(33)], title: ['', 'a\nb', 'x'.repeat(121)],
  goal: ['', 'x'.repeat(4001)], covers: ['T1', ['X1'], []], paths: ['a', ['../a'], ['*'], Array.from({ length: 41 }, (_, n) => `f${n}`)],
  question: ['', 'x'.repeat(1001), 7], recommended: ['', 'x'.repeat(1001), 7], status: ['done', 7],
  options: ['a', [''], ['x'.repeat(201)], Array(7).fill('a')],
  depends_on: ['P1', [7], null], merge_after: ['P1', [7], ['!'], null, Array(41).fill('a')], id: [7, 'x', 'P01'], page: [0, 1.5, '2'], size: [0, 101, '20'], kind: ['owner', 'other'],
  config: ['A B', '', 'x'.repeat(33), 7], piece: ['x', 'T1', 7], handoff: ['', 'x'.repeat(4001), 7],
  body: ['', 'x'.repeat(2001)], text: ['', 7], to: ['everyone', 7], summary: ['', 'x'.repeat(4001), 7],
};
const badFor = (command, field) => {
  if (field === 'id' && ['wake', 'retire'].includes(command)) return [7, 'P1', 'm0', 'reporter', 'all'];
  if (command === 'report' && field === 'summary') return ['', 'x'.repeat(4001), 7];
  if (field === 'id' && command.startsWith('note.')) return [7, 'P1', 'N0'];
  if (field === 'paths' && command.startsWith('note.')) return ['a', ['../a'], Array(11).fill('a')];
  if (field === 'paths') return [...BAD_VALUES.paths, []];
  if (field === 'text') return ['say', 'wake'].includes(command) ? ['', 7, 'x'.repeat(2001)] : ['', 7, 'x'.repeat(201)];
  return BAD_VALUES[field];
};
const problemsOf = async (command, args) => {
  const reply = await send(command, args);
  return [reply.code, reply.problems ?? []];
};

describe('every field of every command', () => {
  const cases = Object.entries(COMMANDS).flatMap(([command, valid]) => Object.keys(valid).map(field => [command, field]));

  it.each(cases)('%s refuses a bad %s by name, changing nothing', async (command, field) => {
    const before = dump(run.db);
    for (const value of badFor(command, field)) {
      const [code, problems] = await problemsOf(command, { ...COMMANDS[command], [field]: value });
      expect([value, code, problems]).toEqual([value, 2, [expect.stringMatching(new RegExp(`^${field}\\b`))]]);
    }
    expect(dump(run.db)).toEqual(before);
  });

  it.each(Object.keys({ key: 1, ...piece }))('plan.add refuses a bad pieces[0].%s by name', async field => {
    for (const value of badFor('plan.add', field)) {
      const [code, problems] = await problemsOf('plan.add', { ...COMMANDS['plan.add'], pieces: [{ key: 'a', ...piece, [field]: value }] });
      expect([value, code, problems]).toEqual([value, 2, [expect.stringMatching(new RegExp(`^pieces\\[0\\]\\.${field}\\b`))]]);
    }
  });

  it.each(Object.keys(COMMANDS))('%s refuses an unknown field', async command => {
    expect(await problemsOf(command, { ...COMMANDS[command], colour: 'red' })).toEqual([2, ['colour: unknown field']]);
  });

  it.each(['scope', 'reason'])('plan.add is refused without its %s', async field => {
    await send('claim', { id: 'P0' });
    const before = dump(run.db);
    const { [field]: _, ...rest } = COMMANDS['plan.add'];
    expect(await problemsOf('plan.add', rest)).toEqual([2, [`${field}: is required`]]);
    expect(dump(run.db)).toEqual(before);
  });

  it('reports all the problems of a request together, and a missing field', async () => {
    const [, problems] = await problemsOf('piece.add', { title: '', covers: ['T1'], paths: ['a'], colour: 1 });
    expect(problems.map(problem => problem.split(':')[0]).sort()).toEqual(['colour', 'goal', 'title']);
    expect((await problemsOf('piece.amend', { id: 'P1' }))[0]).toBe(2);
    expect((await problemsOf('note.edit', { id: 'N1' }))[0]).toBe(2);
  });
});

describe('asking the owner', () => {
  it('takes each --option of ask-owner, commas and all', async () => {
    const asked = await crew(env(0), ['ask-owner', '--question', 'Which?', '--option', 'one, the first', '--option', 'two', '--recommended', '(a) it is first']);
    expect([asked.code, asked.result]).toEqual([0, { asked: 'Q1' }]);
    expect(run.board.read(run.runId).questions[0]).toMatchObject({ asked_by: 'm1', options: ['one, the first', 'two'], answer: null });
  });
});

describe('the socket', () => {
  it('belongs to the owner alone', () => {
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
  });

  it('is named short, under s/ of the crew folder', () => {
    expect(socketPath).toBe(path.join(run.home, 's', `${run.runId.slice(0, 8)}.sock`));
    expect(() => socketPathFor(`/${'x'.repeat(100)}`, run.runId)).toThrow(/too long/);
  });

  it('left over by a killed service is replaced', async () => {
    await server.close();
    const script = `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write('up'))`;
    const child = spawn(process.execPath, ['-e', script]);
    await new Promise(resolve => child.stdout.once('data', resolve));
    const gone = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await gone;
    expect(existsSync(socketPath)).toBe(true);
    await server.listen();
    expect((await send('status')).code).toBe(0);
  });

  it('is not taken from a running service, and is removed when the service closes', async () => {
    const second = createCrewServer({ board: run.board, runId: run.runId, socketPath });
    await expect(second.listen()).rejects.toThrow(/already/);
    expect((await send('status')).code).toBe(0);
    await server.close();
    expect(existsSync(socketPath)).toBe(false);
  });
});

describe('the crew command', () => {
  const source = () => readFileSync(CLIENT, 'utf8');

  it('is one file of Node 18 syntax that loads only Node modules', () => {
    // ES2022 is what Node 18 reads; a script, because an installed copy has no package.json.
    const tree = parse(source(), { ecmaVersion: 2022, sourceType: 'script', allowHashBang: true });
    const loaded = [];
    const walk = node => {
      if (node.type === 'ImportExpression') throw new Error('import() in the client');
      if (node.type === 'CallExpression' && node.callee.name === 'require') loaded.push(node.arguments[0]?.value);
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) if (typeof child?.type === 'string') walk(child);
      }
    };
    walk(tree);
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.filter(name => !['node:net', 'node:fs'].includes(name))).toEqual([]);
    // Methods newer than Node 18.
    expect(source()).not.toMatch(/\.(toSorted|toReversed|toSpliced|findLast|groupBy|fromAsync|union|isWellFormed|withResolvers)\b/);
  });

  it('works as a copy with no extension and no package around it', async () => {
    const copy = path.join(run.folder.root, 'crew-command');
    copyFileSync(CLIENT, copy);
    chmodSync(copy, 0o700);
    const done = await crew(env(0), ['status'], { file: copy });
    expect([done.code, done.result.you]).toEqual([0, 'm1']);
  });
});
