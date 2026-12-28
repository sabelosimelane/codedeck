/**
 * What the owner reads about a crew from another terminal: the whole board, through the service
 * process (Spec §10.4), and the figures of a run (§14.2). Only reads.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { internalRepair, readRows } from './board/rows.js';
import { absolute, demand, isObject, text } from './guard.js';
import { clean } from './terminal/screen.js';

const NOT_REPORTED = 'not reported';

function runRow(db, runId) {
  const [run] = readRows(db, 'crew_runs', { id: text(runId, 'the run id') });
  demand(run, 'no such crew run');
  return run;
}

export function boardLines(db, runId) {
  const run = runRow(db, runId);
  const of = table => readRows(db, table, { run_id: runId });
  const pieces = of('pieces');
  const section = (title, lines) => ['', `${title}:`, ...(lines.length > 0 ? lines : ['  none'])];
  return [
    `Round ${run.round} · ${run.status}${run.scope ? ` · ${run.scope}` : ''}`,
    run.phase_source === null ? 'No plan file.' : `${run.phase_heading} (${run.phase_source})`,
    ...section('Units', of('units').filter(unit => unit.round === run.round).map(unit => `  ${unit.id} ${unit.done ? 'done' : 'open'}  ${unit.text}`)),
    ...section('Pieces', pieces.map(piece => `  ${piece.id} ${piece.status}${piece.claimed_by ? ` by ${piece.claimed_by}` : ''}  ${piece.title}${piece.round === run.round ? '' : ` (round ${piece.round})`}`)),
    ...section('Members', of('members').map(member => {
      const held = pieces.find(piece => piece.claimed_by === member.id);
      return `  ${member.id} ${member.status}  ${member.config.provider} ${member.config.model}${held ? `  holds ${held.id}` : ''}`;
    })),
    ...section('Notes', of('notes').map(note => `  ${note.id} ${note.kind}${note.possibly_outdated_by ? ' (possibly outdated)' : ''}  ${note.body}`)),
    ...section('Open questions', of('questions').filter(question => question.answer === null).map(question => `  ${question.id}  ${question.question}`)),
  ].map(clean);
}

/** The time covered by any of the turns, and the most members in one at once. */
function overlapping(turns) {
  const edges = turns.flatMap(turn => [[Date.parse(turn.started_at), 1], [Date.parse(turn.ended_at), -1]])
    // An end before a start at the same moment: one after the other is not at once.
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let since = 0;
  let workingMs = 0;
  let mostAtOnce = 0;
  for (const [moment, change] of edges) {
    if (open === 0) since = moment;
    open += change;
    mostAtOnce = Math.max(mostAtOnce, open);
    if (open === 0) workingMs += moment - since;
  }
  return { workingMs, mostAtOnce };
}

/** The sum of what was reported, or null when nothing was. */
const sum = values => {
  const given = values.filter(value => value !== null);
  return given.length === 0 ? null : given.reduce((total, value) => total + value, 0);
};

/** What a round has used of its limits: the time its turns cover, a running one up to `now`, and the tokens reported. */
export function spentOf(db, runId, round, now) {
  demand(now instanceof Date, 'spentOf: now must be a time');
  const turns = readRows(db, 'turns', { run_id: runId, round }).map(turn => ({ ...turn, ended_at: turn.ended_at ?? now.toISOString() }));
  return { workingMs: overlapping(turns).workingMs, tokens: sum(turns.flatMap(turn => [turn.input_tokens, turn.output_tokens])) ?? 0 };
}

export function statsOf(db, runId) {
  runRow(db, runId);
  const of = table => readRows(db, table, { run_id: runId });
  const turns = of('turns').filter(turn => turn.ended_at !== null);
  const pieces = of('pieces');
  const events = of('events');
  const count = kind => events.filter(event => event.kind === kind).length;
  const members = of('members').map(member => {
    const mine = turns.filter(turn => turn.member_id === member.id);
    return {
      id: member.id, provider: member.config.provider, model: member.config.model, turns: mine.length,
      workingMs: mine.reduce((total, turn) => total + Date.parse(turn.ended_at) - Date.parse(turn.started_at), 0),
      inputTokens: sum(mine.map(turn => turn.input_tokens)), outputTokens: sum(mine.map(turn => turn.output_tokens)), costUsd: sum(mine.map(turn => turn.cost_usd)),
      turnsWithoutTokens: mine.filter(turn => turn.input_tokens === null || turn.output_tokens === null).length,
      turnsWithoutCost: mine.filter(turn => turn.cost_usd === null).length,
    };
  });
  return {
    run: runId,
    workingMs: overlapping(turns).workingMs,
    // The reporter is not one of the crew at work.
    mostAtOnce: overlapping(turns.filter(turn => turn.member_id !== 'reporter')).mostAtOnce,
    members,
    piecesMerged: pieces.filter(piece => piece.kind !== 'split' && piece.status === 'merged').length,
    released: count('release'),
    conflictedUpdates: count('update_conflict'),
    failedChecks: count('check_failed'),
    repairPieces: pieces.filter(internalRepair).length,
    reopenings: count('reopened'),
  };
}

const time = ms => `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
const missing = turns => (turns === 0 ? '' : ` (${turns} ${turns === 1 ? 'turn' : 'turns'} ${NOT_REPORTED})`);

export function statsLines(stats) {
  return [
    `Working time ${time(stats.workingMs)}, at most ${stats.mostAtOnce} at once`,
    ...stats.members.map(member => [
      `${member.id} (${member.provider}, ${clean(member.model)}): ${member.turns} ${member.turns === 1 ? 'turn' : 'turns'}, ${time(member.workingMs)}`,
      member.inputTokens === null && member.outputTokens === null ? `tokens ${NOT_REPORTED}`
        : `${member.inputTokens ?? NOT_REPORTED} in, ${member.outputTokens ?? NOT_REPORTED} out${missing(member.turnsWithoutTokens)}`,
      member.costUsd === null ? `cost ${NOT_REPORTED}` : `$${member.costUsd.toFixed(2)}${missing(member.turnsWithoutCost)}`,
    ].join(', ')),
    `Pieces merged ${stats.piecesMerged}, released ${stats.released}, repair pieces ${stats.repairPieces}`,
    `Updates that conflicted ${stats.conflictedUpdates}, checks that failed ${stats.failedChecks}, reopenings ${stats.reopenings}`,
  ];
}

/** Where a service says how the owner's terminal reaches it; gone when it closes. */
const ownerFile = socketPath => socketPath.replace(/\.sock$/, '.json');

export function writeOwnerFile({ socketPath, worktree }) {
  const token = randomBytes(32).toString('hex');
  writeFileSync(ownerFile(socketPath), JSON.stringify({ worktree, token }), { mode: 0o600 });
  return token;
}

export const removeOwnerFile = socketPath => rmSync(ownerFile(socketPath), { force: true });

/** What a service wrote for its owner, or null when no service left the file. */
export function readOwnerFile(socketPath) {
  const file = ownerFile(socketPath);
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
    // The parser's message would quote the token.
    throw new Error(`${file} is not JSON`);
  }
  demand(isObject(value), `${file} must be an object`);
  absolute(value.worktree, `${file}: worktree`);
  demand(typeof value.token === 'string' && /^[0-9a-f]{64}$/.test(value.token), `${file}: token must be 64 hex digits`);
  return value;
}

function servedAt(home, worktree) {
  const folder = path.join(home, 's');
  let names;
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => name.endsWith('.json')).flatMap(name => {
    const socketPath = path.join(folder, name.replace(/\.json$/, '.sock'));
    const value = readOwnerFile(socketPath);
    // Null: the crew left while the folder was read.
    return value?.worktree === worktree ? [{ token: value.token, socketPath }] : [];
  });
}

export const ask = (socketPath, request) => new Promise((resolve, reject) => {
  const chunks = [];
  const socket = net.connect(socketPath, () => socket.end(`${JSON.stringify(request)}\n`));
  socket.on('data', chunk => chunks.push(chunk));
  socket.on('error', reject);
  socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

/** The board of the crew serving this worktree, as lines. */
export async function askBoard(home, worktree) {
  for (const { token, socketPath } of servedAt(home, worktree)) {
    let answer;
    try {
      answer = await ask(socketPath, { token, command: 'board', args: {} });
    } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) continue; // left by a crew that was killed
      throw error;
    }
    const reply = JSON.parse(answer);
    if (reply.code !== 0) throw new Error(text(reply.error, 'the reply: error'));
    demand(Array.isArray(reply.result) && reply.result.every(line => typeof line === 'string'), 'the reply: result must be lines');
    return reply.result;
  }
  throw new Error(`no crew is running for ${worktree}: \`board\` asks the one that is`);
}
