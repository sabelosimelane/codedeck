// An adaptive round with a real run worktree, real member worktrees, the merge queue and the service
// socket, for the admission cases. Names are invented.
import { createHash } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { createBoard, memberFolder } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readUnits } from '../src/board/units.js';
import { validateProjectConfig } from '../src/config.js';
import { createMerge } from '../src/merge.js';
import { createCrewServer, socketPathFor } from '../src/service/server.js';
import { commitSnapshot } from '../src/snapshot.js';
import { crew } from './client.js';
import { profile } from './profile.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from './repo.js';

export const MINUTE = 60_000;
const OBLIGATIONS = '.codedeck/runs/ab12/obligations.json';
const sha = value => createHash('sha256').update(value).digest('hex');

/** An estimate as a member gives it: `work` is `{ P1: minutes }` for every unfinished piece. */
export const estimate = (work, { startup = 1, briefing = 1, integration = 1, verification = 0, exclusive = [] } = {}) => ({
  basis: { kind: 'judgement', evidence: 'two modules of about the same size' },
  work: Object.entries(work).map(([piece, minutes]) => ({ piece, ms: minutes * MINUTE })),
  startupMs: startup * MINUTE, briefingMs: briefing * MINUTE, integrationMs: integration * MINUTE, verificationMs: verification * MINUTE,
  exclusive, output: 'the second module with its tests', stop: 'when its tests pass',
});

const obligation = (index, told) => ({
  id: `R${index + 1}`, source: { path: 'request', digest: sha('request'), line: index + 1, section: null }, occurrence: 1, text: told, phase: null,
});

export async function staffingRun({ reports = ['Totals are wrong', 'Menu stays open'], limits = {}, files = {}, links = {} } = {}) {
  const folder = temporaryFolder();
  const home = path.join(folder.root, 'crew');
  const main = repository(folder.root, { 'README.md': 'app\n', '.gitignore': '.codedeck/\n', 'src/api/login.js': 'x\n', ...files });
  for (const [name, target] of Object.entries(links)) symlinkSync(target, path.join(main, name));
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'links');
  const worktree = linkedWorktree(main);
  const content = `${JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: reports.map((told, index) => obligation(index, told)) })}\n`;
  writeFiles(worktree, { [OBLIGATIONS]: content });
  const brief = `Build what is asked. OBLIGATIONS ${OBLIGATIONS} sha256=${sha(content)} is what was asked.`;
  const { tree, commit } = await commitSnapshot(worktree, 'crew: start');
  const file = path.join(home, 'crew.db');
  const profileOfRun = profile({ staffing: 'self', limits: { ...profile().limits, active: 2, total: 3, ...limits } });
  const services = { env: async () => ({}) };

  let db;
  let board;
  let merge;
  let server;
  let socketPath;
  const internal = [];
  const tokens = new Map();
  let runId;

  async function open() {
    db = openDatabase(file);
    board = createBoard({ db, home, adaptive: { intent: 'deliver' } });
  }
  async function serve() {
    merge = createMerge({ board, runId, home, services, inWorkflow: () => false });
    socketPath = socketPathFor(home, runId);
    server = createCrewServer({ board, runId, socketPath, onError: error => internal.push(error) });
    await server.listen();
  }
  const addWorktree = (memberId, at) => {
    git(worktree, 'worktree', 'add', '-q', '--detach', memberFolder(home, runId, memberId), at);
  };

  await open();
  runId = board.createRun({
    runWorktree: worktree, gitDir: path.join(main, '.git'), profile: profileOfRun,
    projectConfig: validateProjectConfig({ version: 1, checks: { piece: ['true'] }, sharedPaths: ['package.json'] }), tree, commit,
  });
  git(worktree, 'update-ref', `refs/codedeck-crew/${runId.slice(0, 8)}/integration`, commit);
  board.startRound(runId, { brief, found: readUnits({ brief, worktree, adaptive: true }) });
  await serve();

  const run = {
    folder, home, worktree, internal,
    get db() { return db; },
    get board() { return board; },
    get merge() { return merge; },
    runId: () => runId,
    as: memberId => ({ runId, memberId }),
    /** A member that is already there and idle, with a worktree of its own. */
    member() {
      const next = board.read(runId).members.length + 1;
      const added = board.addMember(runId, { config: profileOfRun.members[0], worktree: memberFolder(home, runId, `m${next}`) });
      addWorktree(added.id, board.read(runId).run.integration_commit);
      tokens.set(added.id, added.token);
      return added.id;
    },
    /** What the service does for a reserved member before its first turn. */
    launch(memberId) {
      addWorktree(memberId, board.read(runId).run.integration_commit);
      board.setStatus(runId, memberId, 'idle');
    },
    /** m1 takes the split and adds these pieces; it holds the first. */
    plan(pieces) {
      board.claim(run.as('m1'), { id: 'P0' });
      return board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as the brief asks', pieces });
    },
    /** `crew <args>` as that member runs it. */
    crew(memberId, args) {
      if (!tokens.has(memberId)) tokens.set(memberId, board.renewToken(runId, memberId));
      return crew({ CREW_SOCKET: socketPath, CREW_TOKEN: tokens.get(memberId) }, args);
    },
    recruit(piece, given, memberId = 'm1') {
      return run.crew(memberId, ['recruit', '--config', 'builder', '--piece', piece, '--reason', 'an independent module',
        '--handoff', `Build ${piece}.`, '--estimate', JSON.stringify(given)]);
    },
    /** Writes files in the member's worktree and commits them. */
    commit(memberId, written, message = 'work') {
      const at = memberFolder(home, runId, memberId);
      writeFiles(at, written);
      git(at, 'add', '-A');
      git(at, 'commit', '-q', '--no-verify', '-m', message);
      return git(at, 'rev-parse', 'HEAD');
    },
    finish: (memberId, summary = 'built') => merge.finish(run.as(memberId), { summary }),
    integration: () => git(worktree, 'rev-parse', `refs/codedeck-crew/${runId.slice(0, 8)}/integration`),
    contains: commitId => git(worktree, 'rev-list', run.integration()).split('\n').includes(commitId),
    pieces: () => board.read(runId).pieces,
    piece: id => run.pieces().find(one => one.id === id),
    members: () => board.read(runId).members,
    units: () => board.read(runId).units,
    /** What would give somebody a turn: a member started, or a message sent to wake one. */
    turnsGiven: () => ({
      members: run.members().length,
      wakes: db.prepare('SELECT count(*) FROM messages WHERE wakes = 1').pluck().get(),
    }),
    /** The crew was killed: the database is closed and another program opens it. */
    async restart() {
      await server.close();
      db.close();
      await open();
      await serve();
    },
    async close() {
      await server.close();
      db.close();
      folder.remove();
    },
  };
  run.member();
  return run;
}
