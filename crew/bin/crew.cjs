#!/usr/bin/env node
'use strict';
// The member command (Spec §8.1): one JSON request and one JSON reply over the crew's socket.
// One file, Node 18 or later, Node's own modules only: an agent's shell may find any Node.
const net = require('node:net');
const fs = require('node:fs');

const MOST_BYTES = 64 * 1024;
const list = value => (value === '' ? [] : value.split(','));
const number = value => (/^\d+$/.test(value) ? Number(value) : value);
const paging = { '--page': ['page', number], '--size': ['size', number] };
const noteFlags = { '--kind': ['kind', String], '--body': ['body', String], '--paths': ['paths', list] };
const pieceFlags = {
  '--title': ['title', String], '--goal': ['goal', String], '--covers': ['covers', list], '--paths': ['paths', list],
  '--depends-on': ['depends_on', list], '--merge-after': ['merge_after', list],
};

// Each command: the words, the values that follow them in order, the flags, and whether it reads a file.
const COMMANDS = {
  status: {},
  brief: {},
  'plan add': { file: true },
  estimate: { file: true },
  'piece add': { flags: { ...pieceFlags, '--issue-ids': ['issueIds', list], '--activity': ['activity', String],
    '--premise': ['premise', readPremise], '--repairs': ['repairs', list], '--findings': ['findings', readFindings], '--classification': ['classification', String],
    '--reason': ['reason', String], '--check-id': ['checkId', String], '--assumes': ['assumes', String] } },
  'piece amend': { values: ['id'], flags: pieceFlags },
  'piece drop': { values: ['id'] },
  'piece list': { flags: paging },
  'piece show': { values: ['id'] },
  premise: { file: true },
  claim: { values: ['id'] },
  release: { flags: { '--reason': ['reason', String] } },
  'note add': { flags: noteFlags },
  'note edit': { values: ['id'], flags: noteFlags },
  'note delete': { values: ['id'] },
  'note confirm': { values: ['id'] },
  'note search': { optional: 'text', flags: paging },
  say: { values: ['to', 'text'] },
  inbox: { flags: paging },
  wait: {},
  investigate: { file: true },
  evidence: { file: true },
  conclude: { flags: { '--result': ['result', String], '--reason': ['reason', String] } },
  test: { file: true },
  diagnose: { file: true },
  unable: { file: true },
  reconcile: { file: true },
  recruit: { flags: { '--config': ['config', String], '--reason': ['reason', String], '--piece': ['piece', String], '--handoff': ['handoff', String], '--estimate': ['estimate', readEstimate] } },
  wake: { values: ['id', 'text'] },
  retire: { optional: 'id', flags: { '--reason': ['reason', String] } },
  update: {},
  check: {},
  finish: { flags: { '--summary': ['summary', String], '--tested': ['tested', String] } },
  'ask-owner': { flags: {
    '--question': ['question', String], '--recommended': ['recommended', String], '--option': ['options', String, 'each'],
    '--kind': ['kind', String], '--targets': ['targets', list], '--dependants': ['dependants', list],
    '--evidence': ['evidence', String, 'each'], '--rule-path': ['rulePath', String], '--rule-line': ['ruleLine', number],
    '--rule-quote': ['ruleQuote', String], '--undo': ['undo', String], '--revises': ['revises', String],
  } },
  report: { flags: { '--status': ['status', String], '--summary': ['summary', String] } },
};

class Failure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const usage = message => new Failure(2, `${message}\nCommands: ${Object.keys(COMMANDS).join(', ')}`);

function readEstimate(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw usage('--estimate needs a JSON object');
  }
}

function readPremise(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw usage('--premise needs a JSON object');
  }
}

function readFindings(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw usage('--findings needs a JSON array');
  }
}

function readFile(file) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw usage(`cannot read ${file}: ${error.code}`);
  }
  let value;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw usage(`${file} is not JSON: ${error.message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw usage(`${file} must hold a JSON object`);
  return value;
}

function parse(argv) {
  const two = argv.slice(0, 2).join(' ');
  const name = Object.hasOwn(COMMANDS, two) ? two : argv[0];
  if (!name || !Object.hasOwn(COMMANDS, name)) throw usage(`unknown command ${JSON.stringify(two)}`);
  const { values = [], optional, flags = {}, file = false } = COMMANDS[name];
  let args = {};
  const given = [];
  const rest = argv.slice(name.split(' ').length);
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (!word.startsWith('--')) {
      given.push(word);
      continue;
    }
    const flag = file && word === '--file' ? 'file' : Object.hasOwn(flags, word) && flags[word];
    if (!flag) throw usage(`${name} takes no ${word}`);
    index += 1;
    if (rest[index] === undefined) throw usage(`${word} needs a value`);
    if (flag === 'file') args = readFile(rest[index]);
    // `each`: the flag may be given several times, one value each.
    else if (flag[2] === 'each') args[flag[0]] = [...(args[flag[0]] ?? []), flag[1](rest[index])];
    else args[flag[0]] = flag[1](rest[index]);
  }
  if (file && !rest.includes('--file')) throw usage(`${name} needs --file <json>`);
  if (given.length < values.length || given.length > values.length + (optional ? 1 : 0)) {
    throw usage(`${name} takes ${values.map(value => `<${value}>`).join(' ') || (optional ? `[${optional}]` : 'no further words')}`);
  }
  values.forEach((value, index) => { args[value] = given[index]; });
  if (optional && given.length > values.length) args[optional] = given[values.length];
  return { command: name.replace(' ', '.'), args };
}

function send(socketPath, line) {
  return new Promise((resolve, reject) => {
    let reply = '';
    let connected = false;
    const socket = net.connect(socketPath, () => {
      connected = true;
      socket.write(line);
    });
    socket.setEncoding('utf8');
    socket.on('data', chunk => { reply += chunk; });
    socket.on('error', error => {
      if (!reply) reject(new Failure(connected ? 5 : 4, connected ? `the crew closed the connection: ${error.code}` : `no crew is running (${error.code})`));
    });
    socket.on('close', () => {
      try {
        resolve(JSON.parse(reply));
      } catch {
        reject(new Failure(5, 'the crew gave no reply'));
      }
    });
  });
}

async function main(argv) {
  const { command, args } = parse(argv);
  const { CREW_SOCKET: socketPath, CREW_TOKEN: token } = process.env;
  if (!socketPath || !token) throw new Failure(4, 'no crew is running here: CREW_SOCKET and CREW_TOKEN are not set');
  const line = `${JSON.stringify({ token, command, args })}\n`;
  if (Buffer.byteLength(line) > MOST_BYTES + 1) throw usage('a request is at most 64 KiB');
  const reply = await send(socketPath, line);
  if (reply.code === 0) {
    process.stdout.write(`${JSON.stringify(reply.result, null, 2)}\n`);
    return;
  }
  const problems = Array.isArray(reply.problems) ? reply.problems.map(problem => `\n  - ${problem}`).join('') : '';
  throw new Failure(Number.isInteger(reply.code) ? reply.code : 5, `${reply.error}${problems}`);
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`crew: ${error.message}\n`);
  process.exitCode = error instanceof Failure ? error.code : 5;
});
