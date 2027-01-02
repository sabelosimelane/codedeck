/** Rules that broke in review: each is tested for every case of it that was probed, with scripted agents. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adapterOf } from '../src/adapters/index.js';
import { createCrewDriver } from '../src/driver.js';
import { openDatabase } from '../src/board/db.js';
import { readSettings, saveSettings } from '../src/settings.js';
import { readUnits } from '../src/board/units.js';
import { runCommand } from '../src/command.js';
import { createProcessLog, signalGroup } from '../src/processes.js';
import { runTurn } from '../src/turns.js';
import { planned, scriptedRun } from '../test-support/board.js';
import { mergeRun } from '../test-support/merge.js';
import { BIN, BRIEF, project, TWO_PHASES } from '../test-support/project.js';
import { git, temporaryFolder, writeFiles } from '../test-support/repo.js';

let at;
afterEach(async () => { await at?.remove(); at = null; });

const send = async (crew, text = BRIEF) => {
  crew.post({ type: 'brief', brief: text });
  return crew.advance();
};
const beforeTurns = script => at.beforeTurns(script);
const editProfile = change => {
  const { enabled, profiles, revision } = readSettings(at.home);
  change(profiles.standard);
  saveSettings(at.home, { enabled, profiles, revision });
};
const overwriteLimit = active => {
  // Exercise the database read guard, bypassing normal validation only in this corruption test.
  const db = openDatabase(path.join(at.home, 'crew.db'));
  try {
    db.prepare("UPDATE crew_settings SET settings = json_set(settings, '$.profiles.standard.limits.active', ?)").run(active);
  } finally {
    db.close();
  }
};
const file = name => path.join(at.folder.root, name);
/**
 * Once a piece is open m1 recruits m2, and then holds nothing until m2 has retired it: one that holds a
 * piece cannot be retired by another (§13). Returns what ends this, which fails when a command was refused.
 */
const handOver = () => {
  const [retired, refused] = [file('retired'), file('refused')];
  const undo = beforeTurns(`case "$PWD" in
*/m1) if said=$(crew recruit --config builder --reason r --handoff h 2>&1); then
    n=0; while [ ! -f "${retired}" ] && [ ! -f "${refused}" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done
    [ -f "${retired}" ] || echo "m1 was not retired after it recruited" >> "${refused}"
    export STANDIN_MODE=lazy
  else case "$said" in *"no piece is open"*) ;; *) echo "recruit: $said" >> "${refused}";; esac; fi;;
*/m2) [ -f "${retired}" ] || { if said=$(crew retire m1 --reason r 2>&1); then touch "${retired}"; else echo "retire: $said" >> "${refused}"; fi; };;
esac`);
  return () => {
    undo();
    expect(existsSync(refused) ? readFileSync(refused, 'utf8') : '').toBe('');
    expect(at.rows('members').find(member => member.id === 'm1').status).toBe('retired');
  };
};

describe('every command a member sends reaches the running service', () => {
  const inFirstTurn = async (command, more = {}) => {
    at = project({ mode: 'lazy', ...more });
    beforeTurns(`[ -f "${file('code')}" ] || { ${command} </dev/null >"${file('said')}" 2>&1; echo $? > "${file('code')}"; }`);
    await send(await at.crew());
    return { code: Number(readFileSync(file('code'), 'utf8')), said: readFileSync(file('said'), 'utf8') };
  };

  it('runs the checks for crew check', async () => {
    expect((await inFirstTurn('crew check', { checks: { piece: ['true'], final: ['true'] } })).code).toBe(0);
  }, 120_000);

  it('answers 3 for a failing crew check', async () => {
    const found = await inFirstTurn('crew check', { checks: { piece: ['echo nope; false'], final: ['true'] } });
    expect(found).toMatchObject({ code: 3, said: expect.stringContaining('nope') });
  }, 120_000);

  it.each([
    ['status', 'crew status'],
    ['update', 'crew update'],
    ['finish', 'crew finish --summary x'],
    ['report', 'crew report --status complete --summary s'],
    ['recruit', 'crew recruit --config builder --reason r --handoff h'],
  ])('reaches an operation for %s', async (name, command) => {
    const found = await inFirstTurn(command);
    expect([0, 3], found.said).toContain(found.code);
    expect(found.said).not.toMatch(/internal error/);
  }, 120_000);
});

describe('only the merge queue takes a piece that is merging from its member', () => {
  // Keep both markers outside the member's Git worktree. A missing peer fails the check.
  const waitForMarker = name => `n=0; while [ ! -f ../${name} ]; do n=$((n+1)); [ "$n" -lt 1000 ] || { echo "timed out waiting for ${name}" >&2; exit 1; }; sleep 0.02; done`;
  const holdCheck = `touch ../check-running || exit 1; ${waitForMarker('check-release')}`;
  const release = member => writeFileSync(path.join(member, '..', 'check-release'), '');
  const merging = async (check, during) => {
    const run = await mergeRun({ checks: [`${holdCheck}; ${check}`] });
    try {
      const config = { name: 'builder', provider: 'claude', model: 'opus', effort: null, count: 1 };
      const other = { runId: run.runId, memberId: run.board.addMember(run.runId, { config, worktree: run.member }).id };
      run.build('P1', { 'src/form/form.js': 'x\n' });
      const going = run.finish().then(() => 'merged', () => 'refused');
      let did = 'done';
      try {
        const started = path.join(run.member, '..', 'check-running');
        for (let n = 0; n < 500 && !existsSync(started); n++) await new Promise(resolve => setTimeout(resolve, 20));
        expect(existsSync(started)).toBe(true);
        expect(run.piece('P1').status).toBe('merging');
        try {
          during(run, other);
        } catch {
          did = 'refused';
        }
      } finally {
        release(run.member);
        await going;
      }
      const piece = run.piece('P1');
      return { did, result: await going, status: piece.status, holder: piece.claimed_by, recorded: run.integration() === run.run().integration_commit };
    } finally {
      run.close();
    }
  };
  const fail = run => run.board.endMember(run.runId, 'm1', 'failed');

  it.each([
    ['its member fails and the check passes', 'true', fail, { did: 'done', result: 'merged', status: 'merged', holder: null }],
    ['its member fails and the check fails', 'false', fail, { did: 'done', result: 'refused', status: 'open', holder: null }],
    ['its member fails and another claims it', 'true', (run, other) => { fail(run); run.board.claim(other, { id: 'P1' }); }, { did: 'refused', result: 'merged', status: 'merged', holder: null }],
    ['the service releases it', 'true', run => run.board.releaseByService(run.runId, 'P1', 'turns used'), { did: 'refused', result: 'merged', status: 'merged', holder: null }],
    ['its member releases it', 'true', run => run.board.release(run.who, { reason: 'r' }), { did: 'refused', result: 'merged', status: 'merged', holder: null }],
    ['another drops it', 'true', (run, other) => run.board.pieceDrop(other, { id: 'P1' }), { did: 'refused', result: 'merged', status: 'merged', holder: null }],
  ])('keeps the ref recorded when %s', async (name, check, during, wanted) => {
    expect(await merging(check, during)).toEqual({ ...wanted, recorded: true });
  }, 60_000);

  it('waits for the merge of a member that failed, and asks nothing meanwhile', async () => {
    at = project({ checks: { piece: [holdCheck], final: ['true'] } });
    writeFileSync(file('plan.json'), JSON.stringify({ scope: 'phase', reason: 'one', pieces: [{ key: 'a', title: 'form', goal: 'g', covers: ['T1', 'T2'], paths: ['src/a/'] }] }));
    // Turn 1 splits and fails. Turn 2 asks for the merge and fails while its piece's check runs.
    beforeTurns(`cat >/dev/null
echo x >> "${file('n')}"; turn=$(wc -l < "${file('n')}")
if ! crew status | grep -q '"you": "reporter"'; then
  if [ $turn -eq 1 ]; then crew claim P0 >/dev/null; crew plan add --file "${file('plan.json')}" >/dev/null; echo broken; exit 1; fi
  if [ $turn -eq 2 ]; then
    crew claim P1 >/dev/null; mkdir -p src/a; echo a > src/a/f; git add -A; git commit -qm P1
    (crew finish --summary done >/dev/null 2>&1 &)
    ${waitForMarker('check-running')}
    echo broken; exit 1
  fi
fi`);
    const crew = await at.crew({ print(line) {
      if (line.startsWith('m1: 2 turns in a row failed')) {
        expect(at.rows('pieces').find(piece => piece.id === 'P1').status).toBe('merging');
        release(at.rows('members').find(member => member.id === 'm1').worktree);
      }
    } });
    expect(await send(crew)).toEqual({ status: 'complete' });
    const failed = at.rows('members').find(member => member.id === 'm1');
    expect(failed.status).toBe('failed');
    expect(existsSync(path.join(failed.worktree, '..', 'check-running'))).toBe(true);
    const [run] = at.rows('crew_runs');
    expect(git(at.worktree, 'rev-parse', `refs/codedeck-crew/${run.id.slice(0, 8)}/integration`)).toBe(run.integration_commit);
    expect(at.rows('questions')).toEqual([]);
    expect(at.rows('pieces').find(piece => piece.id === 'P1')).toMatchObject({ status: 'merged', claimed_by: null });
  }, 120_000);
});

describe('a round runs on the settings read at its start', () => {
  const config = word => JSON.stringify({ version: 1, checks: { piece: [`echo ${word} >> ${file('marks')}`] } });
  const marks = () => readFileSync(file('marks'), 'utf8').trim().split('\n');
  const firstRound = async (more = {}) => {
    at = project({ plan: TWO_PHASES, ...more });
    writeFiles(at.worktree, { 'crew.json': config('old') });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    return { crew, turns: at.turns().length, marks: marks().length };
  };
  const reopened = async (crew, restart) => {
    if (!restart) return crew;
    await crew.close();
    return at.crew();
  };
  const run = () => at.rows('crew_runs')[0];

  it.each([['in the same program', false], ['after a restart', true]])('takes an edited check %s', async (name, restart) => {
    const first = await firstRound();
    writeFiles(at.worktree, { 'crew.json': config('new') });
    expect(await send(await reopened(first.crew, restart))).toEqual({ status: 'complete' });
    expect([...new Set(marks().slice(first.marks))]).toEqual(['new']);
    expect(run().project_config.checks.piece[0]).toContain('new');
  }, 120_000);

  it.each([['in the same program', false], ['after a restart', true]])('takes an edited model and limit %s', async (name, restart) => {
    const first = await firstRound();
    editProfile(profile => {
      profile.members[0].model = 'sonnet';
      profile.limits.turnsPerPiece = 9;
    });
    expect(await send(await reopened(first.crew, restart))).toEqual({ status: 'complete' });
    const models = at.turns().slice(first.turns).map(turn => turn.argv[turn.argv.indexOf('--model') + 1]);
    expect([...new Set(models)]).toEqual(['sonnet']);
    expect(run().profile.limits.turnsPerPiece).toBe(9);
    expect(at.rows('members').map(member => member.config.model)).toEqual(['sonnet', 'sonnet']);
  }, 120_000);

  it('keeps to a lowered limit of active members', async () => {
    const first = await firstRound({ mode: 'pair', count: 2, plan: `${TWO_PHASES}- [ ] Clear the session\n` });
    editProfile(profile => { profile.limits.active = 1; });
    // One piece a turn, so that a second member would have the other piece to take.
    at.env.STANDIN_MODE = 'stepwise';
    await first.crew.close();
    expect(await send(await at.crew())).toEqual({ status: 'complete' });
    expect([...new Set(at.turns().slice(first.turns).map(turn => turn.member))].sort()).toEqual(['m1', 'reporter']);
  }, 120_000);

  it.each([
    ['crew.json', () => writeFiles(at.worktree, { 'crew.json': JSON.stringify({ version: 1, checks: { piece: [] } }) }), () => writeFiles(at.worktree, { 'crew.json': config('new') }), /crew\.json is not valid/],
    ['crew_settings', () => overwriteLimit(99), () => overwriteLimit(2), /profiles.standard.limits.active/],
  ])('refuses the round while %s is invalid, and starts it once it is put right', async (name, breakIt, mend, message) => {
    const first = await firstRound();
    breakIt();
    await expect(send(first.crew)).rejects.toThrow(message);
    expect(run()).toMatchObject({ round: 1, status: 'reported' });
    expect(at.turns()).toHaveLength(first.turns);

    mend();
    first.crew.post({ type: 'answer', text: 'Put right.' });
    expect(await first.crew.advance()).toEqual({ status: 'complete' });
    expect(run()).toMatchObject({ round: 2, status: 'reported' });
  }, 120_000);

  it('asks for the CLI of a reporter of its own before anything is built', async () => {
    at = project({});
    const standard = { ...JSON.parse(readFileSync(path.join(at.home, 'profiles.json'), 'utf8')).profiles.standard,
      reporter: { provider: 'codex', model: 'gpt-6', effort: null } };
    writeFiles(at.home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard } }) });
    const env = { ...at.env, PATH: `${path.join(at.folder.root, 'bin')}:/usr/bin:/bin` };
    await expect(at.crew({ env })).rejects.toThrow('codex is not installed');
    expect(at.turns()).toEqual([]);
  }, 120_000);

  it('builds the refused round after the owner answers in the terminal, and never reports it unbuilt', async () => {
    at = project({});
    const said = [];
    const errors = [];
    const driver = createCrewDriver(await at.crew(), {
      report: status => said.push(status), ask: questions => said.push(questions[0].question),
    }, { onError: error => errors.push(error.message) });
    const brief = identifier => driver.brief({ brief: BRIEF, identifier, round: 'new' });
    brief('1a2b3c4d-1');
    await driver.settled();
    expect(said).toEqual(['complete']);

    const valid = at.read('crew.json');
    writeFiles(at.worktree, { 'crew.json': JSON.stringify({ version: 1, checks: { piece: [] } }) });
    brief('1a2b3c4d-2');
    await driver.settled();
    expect(said[1]).toMatch(/The crew stopped: .*crew\.json is not valid/);
    expect(errors).toHaveLength(1);
    expect(run()).toMatchObject({ round: 1, status: 'reported' });

    writeFiles(at.worktree, { 'crew.json': valid });
    driver.answer({ text: 'Put right.', identifier: '1a2b3c4d-3' });
    await driver.settled();
    expect(said[2]).toBe('complete');
    expect(run()).toMatchObject({ round: 2, status: 'reported' });
  }, 120_000);

  it('goes on after a turn whose end could not be stored', async () => {
    at = project({});
    const crew = await at.crew();
    const db = openDatabase(path.join(at.home, 'crew.db'));
    try {
      db.exec("CREATE TRIGGER full BEFORE UPDATE OF ended_at ON turns BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
      await expect(send(crew)).rejects.toThrow(/disk is full/);
      expect(at.rows('turns').at(-1)).toMatchObject({ ended_at: null, outcome: null });
      db.exec('DROP TRIGGER full');
    } finally {
      db.close();
    }
    crew.post({ type: 'answer', text: 'There is room again.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(at.rows('turns').every(turn => turn.ended_at !== null)).toBe(true);
    expect(at.rows('turns')[0].outcome).toBe('stopped');
  }, 120_000);

  it('puts an error during a round on the board as a question', async () => {
    at = project({ mode: 'ask' });
    const crew = await at.crew();
    expect((await send(crew)).status).toBe('needs_input');
    expect(crew.askFatal(new Error('disk full'))).toMatchObject({ status: 'needs_input' });
    expect(at.rows('questions').at(-1)).toMatchObject({ asked_by: 'service', question: 'The crew stopped: disk full', answer: null });
    expect(run()).toMatchObject({ round: 1, status: 'asking' });
  }, 120_000);

  it('keeps the old check when the file is edited during a round, also after a restart', async () => {
    at = project({ mode: 'ask' });
    writeFiles(at.worktree, { 'crew.json': config('old') });
    const crew = await at.crew();
    expect((await send(crew)).status).toBe('needs_input');
    writeFiles(at.worktree, { 'crew.json': config('new') });
    const next = await reopened(crew, true);
    next.post({ type: 'answer', text: '(a) the current one' });
    expect(await next.advance()).toEqual({ status: 'complete' });
    expect([...new Set(marks())]).toEqual(['old']);
  }, 120_000);

  it('goes on when a member adds a port to crew.json during the round', async () => {
    const added = JSON.stringify({ version: 1, checks: { piece: ['true'] }, sharedPaths: ['crew.json'], ports: ['APP_PORT'] });
    at = project({ mode: 'stepwise', sharedPaths: ['crew.json'] });
    beforeTurns(`[ -f "${file('did')}" ] || { touch "${file('did')}"; echo '${added}' > crew.json; git add crew.json; }`);
    expect(await send(await at.crew())).toEqual({ status: 'complete' });
    expect(at.rows('events').filter(event => event.detail.includes('APP_PORT'))).toEqual([]);
    expect(at.read('crew.json')).toContain('APP_PORT');
  }, 120_000);
});

describe('a turn resumes only a conversation the CLI has created', () => {
  it.each([['before', false], ['after', true]])('completes the round after Ctrl-C %s the conversation existed', async (name, created) => {
    at = project({});
    // As Claude Code does: an id it never created cannot be resumed. The first turn hangs.
    beforeTurns(`for a in "$@"; do [ "$prev" = "--resume" ] && resume="$a"; [ "$prev" = "--session-id" ] && new="$a"; prev="$a"; done
echo "$@" >> "${file('calls')}"
if [ ! -f "${file('started')}" ]; then ${created ? `echo "$new" >> "${file('seen')}";` : ''} touch "${file('started')}"; exec sleep 60; fi
if [ -n "$resume" ] && ! grep -q "$resume" "${file('seen')}" 2>/dev/null; then echo "No conversation found with session ID: $resume" >&2; exit 1; fi
[ -n "$new" ] && echo "$new" >> "${file('seen')}"`);
    const crew = await at.crew();
    const stop = new AbortController();
    crew.post({ type: 'brief', brief: BRIEF });
    const going = crew.advance(stop.signal);
    while (!existsSync(file('started'))) await new Promise(resolve => setTimeout(resolve, 50));
    stop.abort();
    await expect(going).rejects.toThrow(/interrupted/);

    expect(await send(crew, `${BRIEF}Go on.\n`)).toEqual({ status: 'complete' });
    // Nothing was stored for the stopped turn, so no id that may not exist is resumed.
    expect(readFileSync(file('calls'), 'utf8').split('\n')[1]).not.toContain('--resume');
    expect(at.rows('turns').filter(turn => turn.outcome === 'failed')).toEqual([]);
  }, 120_000);
});

describe('ending a process group that has already ended is not an error', () => {
  let folder;
  afterEach(() => { vi.restoreAllMocks(); folder?.remove(); folder = null; });
  const BACKGROUND = 'true & true & true & true';
  /** The race is a matter of chance, so each is repeated for a while. */
  const repeatedly = async (ms, once) => {
    const until = Date.now() + ms;
    for (let done = 0; Date.now() < until; done += 1) await once(done);
  };
  const command = (line, signal = new AbortController().signal) => runCommand(line, { cwd: folder.root, env: { ...process.env }, signal });

  // macOS answers EPERM for this; other systems answer nothing.
  it('signals a group whose only member has ended and waits to be collected', async () => {
    const parent = spawn('perl', ['-e', '$| = 1; my $p = fork; if (!$p) { setpgrp; exit } select(undef, undef, undef, 0.3); print "$p\\n"; sleep 30'], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const pid = Number(await new Promise(resolve => parent.stdout.once('data', resolve)));
      expect(() => signalGroup(pid, 'SIGKILL')).not.toThrow();
    } finally {
      parent.kill('SIGKILL');
    }
  });

  it('still reports EPERM for a group with a living member', () => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    try {
      vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); });
      expect(() => signalGroup(child.pid, 'SIGTERM')).toThrow('kill EPERM');
    } finally {
      vi.restoreAllMocks();
      child.kill('SIGKILL');
    }
  });

  it.each([['a plain check', 'true'], ['a check with background processes', BACKGROUND]])('ends %s', async (name, line) => {
    folder = temporaryFolder('/tmp');
    await repeatedly(8000, async () => expect(await command(line)).toMatchObject({ code: 0 }));
  }, 60_000);

  it('stops a running check', async () => {
    folder = temporaryFolder('/tmp');
    await repeatedly(8000, async done => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 5 + (done % 30));
      await command('sleep 0.01 & sleep 0.02 & sleep 0.015', stop.signal);
    });
  }, 60_000);

  it.each([['', 'cat >/dev/null'], [' with background processes', `cat >/dev/null; ${BACKGROUND}`]])('ends an agent turn%s', async (name, script) => {
    folder = temporaryFolder('/tmp');
    writeFileSync(path.join(folder.root, 'claude'), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(folder.root, 'claude'), 0o755);
    await repeatedly(8000, () => runTurn({
      adapter: adapterOf('claude'), model: 'opus', effort: null, conversationId: null, prompt: 'x', cwd: folder.root,
      env: { ...process.env, PATH: `${folder.root}:${process.env.PATH}` }, logFile: path.join(folder.root, 'log'), timeoutMs: 20_000,
    }));
  }, 60_000);

  it('ends what was left over at a start', async () => {
    folder = temporaryFolder('/tmp');
    await repeatedly(3000, async () => {
      const log = createProcessLog(path.join(folder.root, 'processes'));
      const child = spawn('/bin/sh', ['-c', 'sleep 0.2 & sleep 0.2'], { detached: true, stdio: 'ignore' });
      log.track(child.pid);
      await log.endLeftovers();
    });
  }, 60_000);
});

describe('the members of a round are those its stored profile lists', () => {
  const PLAN = '## Phase 1: Login\n- [ ] One\n- [ ] Two\n- [ ] Three\n\n## Phase 2: Logout\n- [ ] Four\n- [ ] Five\n- [ ] Six\n';
  const entry = (name, model, count) => ({ name, provider: 'claude', model, effort: 'high', count });
  const setProfile = (members, limits = {}) => editProfile(profile => {
    Object.assign(profile, { members, reporter: members[0].name });
    Object.assign(profile.limits, limits);
  });
  const builderTurns = from => at.turns().slice(from).filter(turn => turn.member !== 'reporter');
  const both = [entry('builder', 'opus', 2), entry('second', 'sonnet', 1)];

  it.each([
    ['nothing is edited', null, {}, ['opus', 'opus', 'sonnet']],
    ['the first entry is lowered', [entry('builder', 'opus', 1), entry('second', 'sonnet', 1)], {}, ['opus', 'sonnet']],
    ['the counts are swapped', [entry('builder', 'opus', 1), entry('second', 'sonnet', 2)], {}, ['opus', 'sonnet', 'sonnet']],
    ['the last entry is lowered', [entry('builder', 'opus', 2)], {}, ['opus', 'opus']],
    ['the active limit is lowered', both, { active: 2 }, ['opus', 'opus']],
  ])('runs them when %s', async (name, edited, limits, models) => {
    at = project({ plan: PLAN, mode: 'stepwise' });
    setProfile(both, { active: 3, total: 3 });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    const before = at.turns().length;
    if (edited) setProfile(edited, limits);
    expect(await send(crew)).toEqual({ status: 'complete' });
    const ran = Object.fromEntries(builderTurns(before).map(turn => [turn.member, turn.argv[turn.argv.indexOf('--model') + 1]]));
    expect(Object.values(ran).sort()).toEqual(models);
  }, 120_000);

  it('does not bring back one a lowered count leaves no place for, after a failure and an answer', async () => {
    at = project({ plan: PLAN, mode: 'stepwise', count: 2, limits: { active: 2, total: 3 } });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    setProfile([entry('builder', 'opus', 1)]);
    at.env.STANDIN_MODE = 'garbage';
    expect((await send(crew)).questions[0].question).toMatch(/^All members have failed/);
    const before = at.turns().length;
    at.env.STANDIN_MODE = 'stepwise';
    crew.post({ type: 'answer', text: 'Fixed.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect([...new Set(builderTurns(before).map(turn => turn.member))]).toEqual(['m1']);
  }, 120_000);

  /** Three members of which the next round has room for two, as `takeBrief` leaves them. */
  const benched = check => {
    const run = scriptedRun({ members: 3, staffing: 'self', limits: { active: 3, total: 3, minutes: 60 } });
    try {
      for (const member of run.board.read(run.runId).members) mkdirSync(member.worktree, { recursive: true });
      run.board.setRun(run.runId, { status: 'reported' });
      const { profile, project_config: projectConfig } = run.board.read(run.runId).run;
      const found = readUnits({ brief: BRIEF, worktree: path.join(run.folder.root, 'fix') });
      run.board.newRound(run.runId, { brief: BRIEF, found, profile: { ...profile, limits: { ...profile.limits, active: 2 } }, projectConfig });
      run.board.endMember(run.runId, 'm3', 'failed');
      run.board.claim(run.as('m1'), { id: run.board.read(run.runId).pieces[0].id });
      run.board.planAdd(run.as('m1'), { scope: 'phase', reason: 'r', pieces: [planned('a', ['T1'], ['a/']), planned('b', ['T2'], ['b/'])] });
      run.board.retire(run.as('m1'), { id: 'm2', reason: 'r' });
      check(run, () => run.board.recruit(run.as('m1'), { config: 'builder', reason: 'r', handoff: 'h' }));
    } finally {
      run.close();
    }
  };

  it('does not count one that sits the round out towards limits.total', () => {
    benched((run, recruit) => expect(recruit).not.toThrow());
  });

  it('counts one that is brought back', () => {
    benched((run, recruit) => {
      run.board.revive(run.runId, ['m3']);
      run.board.retire(run.as('m1'), { id: 'm3', reason: 'r' });
      expect(recruit).toThrow(/3 members were started in this round/);
    });
  });
});

describe('a brief that could not be taken in is tried again by the owner\'s answer', () => {
  const SECOND = `${BRIEF}The second brief.\n`;
  const LONG = 'x'.repeat(2001);
  const run = () => at.rows('crew_runs')[0];
  const todo = () => path.join(at.worktree, 'docs/todo.md');
  const swap = (from, to) => writeFileSync(todo(), at.read('docs/todo.md').replace(from, to));
  const ref = () => `refs/codedeck-crew/${run().id.slice(0, 8)}/integration`;
  const cli = () => path.join(at.folder.root, 'bin', 'claude');
  let agent;
  const builtSecond = () => at.turns().some(turn => turn.prompt.includes('The second brief.'));

  it.each([
    ['the plan cannot be read at a new round', () => swap('Add the button', LONG), () => swap(LONG, 'Add the button')],
    ['the run worktree cannot be taken in', () => { writeFiles(at.worktree, { 'owner.txt': 'x\n' }); git(at.worktree, 'update-ref', ref(), 'HEAD'); }, () => git(at.worktree, 'update-ref', ref(), run().integration_commit)],
    ['crew.json is missing', () => renameSync(path.join(at.worktree, 'crew.json'), file('crew.json.away')), () => renameSync(file('crew.json.away'), path.join(at.worktree, 'crew.json'))],
    ['the provider CLI is missing', () => { agent = at.env.PATH; renameSync(cli(), file('claude.away')); at.env.PATH = `${path.join(at.folder.root, 'bin')}:/usr/bin:/bin`; }, () => { renameSync(file('claude.away'), cli()); at.env.PATH = agent; }],
  ])('leaves the last round reported when %s, and then starts the next', async (name, breakIt, mend) => {
    at = project({ plan: TWO_PHASES });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    breakIt();
    await expect(send(crew, SECOND)).rejects.toThrow();
    expect(run()).toMatchObject({ round: 1, status: 'reported' });

    mend();
    crew.post({ type: 'answer', text: 'Put right.' });
    expect(await crew.advance()).toEqual({ status: 'complete' });
    expect(run()).toMatchObject({ round: 2, status: 'reported' });
    expect(builtSecond()).toBe(true);
  }, 120_000);

  it('goes on with the new brief when the plan could not be read during a round', async () => {
    at = project({ mode: 'ask' });
    const crew = await at.crew();
    expect((await send(crew)).status).toBe('needs_input');
    const added = text => swap('- [ ] Check the password\n', `- [ ] Check the password\n- [ ] ${text}\n`);
    added(LONG);
    await expect(send(crew, SECOND)).rejects.toThrow(/over 2000 characters/);

    swap(LONG, 'Third');
    crew.post({ type: 'answer', text: 'Put right.' });
    let result = await crew.advance();
    // The scripted member asks once for each brief it is given.
    if (result.status === 'needs_input') {
      crew.post({ type: 'answer', text: '(a) the current one' });
      result = await crew.advance();
    }
    expect(result).toEqual({ status: 'complete' });
    expect(builtSecond()).toBe(true);
  }, 120_000);
});

describe('after the owner answers, the members the stored profile has room for go on, and no others', () => {
  const PLAN = '## Phase 1: Login\n- [ ] One\n- [ ] Two\n- [ ] Three\n\n## Phase 2: Logout\n- [ ] Four\n- [ ] Five\n- [ ] Six\n';
  const answer = async crew => {
    crew.post({ type: 'answer', text: 'Fixed.' });
    return crew.advance();
  };
  const workedSince = from => [...new Set(at.turns().slice(from).map(turn => turn.member))].filter(id => id !== 'reporter').sort();

  const two = { count: 2, limits: { active: 2, total: 3 } };
  const self = { staffing: 'self', limits: { active: 2, total: 3 } };

  it.each([
    ['m1 was retired and staffing is then fixed with one member', self, { retired: true, change: profile => { profile.staffing = 'fixed'; }, want: ['m2'] }],
    ['m1 was retired and staffing stays self', self, { retired: true, want: ['m2', 'm3'] }],
    ['a place has no member and the count is lowered', { count: 3, limits: { active: 3, total: 3 } }, { unprepared: 'm2', change: profile => { profile.members[0].count = 2; }, want: [expect.any(String), expect.any(String)] }],
  ])('after a round in which all failed, when %s', async (name, start, { retired, unprepared, change, want }) => {
    at = project({ plan: PLAN, mode: 'stepwise', ...start });
    const undo = retired ? handOver() : () => {};
    if (unprepared) writeFileSync(path.join(at.worktree, 'crew.json'), JSON.stringify({ version: 1, setup: [`case "$PWD" in */${unprepared}) exit 1;; esac`], checks: { piece: ['true'] } }));
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    undo();
    if (change) editProfile(change);
    at.env.STANDIN_MODE = 'garbage';
    expect((await send(crew)).questions[0].question).toMatch(/^All members have failed/);
    at.env.STANDIN_MODE = 'stepwise';
    const from = at.turns().length;
    expect(await answer(crew)).toEqual({ status: 'complete' });
    expect(workedSince(from)).toEqual(want);
  }, 120_000);

  it.each([
    ['the count is lowered', profile => { profile.members[0].count = 1; }],
    ['the active limit is lowered', profile => { profile.limits.active = 1; }],
  ])('after a member could not be put at the start of the round, when %s', async (name, change) => {
    at = project({ plan: PLAN, mode: 'stepwise', ...two });
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    editProfile(change);
    const first = at.rows('members').find(member => member.id === 'm1').worktree;
    const lock = path.join(git(first, 'rev-parse', '--path-format=absolute', '--git-dir').trim(), 'index.lock');
    writeFileSync(lock, '');
    const from = at.turns().length;
    await expect(send(crew)).rejects.toThrow(/index\.lock/);
    expect(at.rows('crew_runs')[0]).toMatchObject({ round: 1, status: 'reported' });
    rmSync(lock);
    expect(await answer(crew)).toEqual({ status: 'complete' });
    expect(at.rows('crew_runs')[0].round).toBe(2);
    expect(workedSince(from)).toEqual(['m1']);
  }, 120_000);
});

describe('a group whose members are exiting has no living member, so a refused signal is no error', () => {
  let folder;
  const spawned = [];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const pid of spawned.splice(0)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    folder?.remove();
    folder = null;
  });

  /** What macOS does while a group ends: the signal is refused and `ps` shows its members with E (`?NE`). */
  const exiting = () => {
    folder = temporaryFolder('/tmp');
    writeFileSync(path.join(folder.root, 'ps'), `#!/bin/sh\n/bin/ps "$@" | awk '{ $3 = "?NE"; print }'\n`);
    chmodSync(path.join(folder.root, 'ps'), 0o755);
    vi.stubEnv('PATH', `${folder.root}:${process.env.PATH}`);
    const real = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return real(pid, signal);
    });
  };
  /** A signal sent from an event handler has no caller to throw to, so what escapes is collected. */
  const escaped = async work => {
    const others = process.listeners('uncaughtException');
    const found = [];
    const collect = error => found.push(error.message);
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', collect);
    try {
      await work();
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.removeListener('uncaughtException', collect);
      for (const listener of others) process.on('uncaughtException', listener);
    }
    return found;
  };
  const command = (line, signal) => runCommand(line, { cwd: folder.root, env: { ...process.env }, signal });

  it.each([
    ['a check with background processes', () => command('sleep 1 & true', new AbortController().signal)],
    ['a stopped check', () => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 200);
      return command('sleep 1', stop.signal);
    }],
    ['a plain check', () => command('true', new AbortController().signal)],
    ['a turn with background processes', () => {
      writeFileSync(path.join(folder.root, 'claude'), '#!/bin/sh\ncat >/dev/null; sleep 1 & true\n');
      chmodSync(path.join(folder.root, 'claude'), 0o755);
      return runTurn({
        adapter: adapterOf('claude'), model: 'opus', effort: null, conversationId: null, prompt: 'x', cwd: folder.root,
        env: { ...process.env }, logFile: path.join(folder.root, 'log'), timeoutMs: 20_000,
      });
    }],
    ['leftovers at a start', async () => {
      const log = createProcessLog(path.join(folder.root, 'processes'));
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      spawned.push(child.pid);
      log.track(child.pid);
      await log.endLeftovers();
    }],
  ])('for %s', async (name, work) => {
    exiting();
    expect(await escaped(work)).toEqual([]);
  }, 30_000);
});

describe('whatever the crew starts is on record before it can be killed', () => {
  const living = group => spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8' }).stdout.split('\n')
    .map(line => line.trim().split(/\s+/)).filter(([id, state]) => Number(id) === group && !/^Z|E/.test(state)).length;
  let group = 0;
  afterEach(() => {
    if (group > 1 && living(group) > 0) process.kill(-group, 'SIGKILL');
    group = 0;
  });

  // `ps` answers late for the program that is killed, so that a record which waits for it is never written.
  it.each([
    ['a setup', 'setup', true],
    ['a piece check', 'piece', true],
    ['a final check', 'final', true],
    ['a turn', 'turn', true],
    ['a setup killed well after its record', 'setup', false],
  ])('when the program is killed just after it started %s', async (name, what, slow) => {
    at = project({ count: 1, limits: { active: 1, total: 2 } });
    const flag = file('flag');
    const started = file('started');
    const hang = `if [ ! -f "${flag}" ]; then echo $$ > "${started}"; sleep 120; fi`;
    writeFileSync(path.join(at.worktree, 'crew.json'), JSON.stringify({ version: 1,
      ...(what === 'setup' && { setup: [hang] }),
      checks: { piece: [what === 'piece' ? hang : 'true'], ...(what === 'final' && { final: [hang] }) } }));
    if (what === 'turn') beforeTurns(`case " $* " in *" --version "*) ;; *) ${hang};; esac`);
    if (slow) {
      writeFileSync(file('bin/ps'), `#!/bin/sh\n[ -f "${started}" ] || sleep 0.1\n[ -f "${started}" ] && [ ! -f "${flag}" ] && sleep 1.5\nexec /bin/ps "$@"\n`);
      chmodSync(file('bin/ps'), 0o755);
    }
    const child = spawn(process.execPath, [BIN, 'run', '--brief', 'brief.md', '--profile', 'standard'], { cwd: at.worktree, env: at.env, stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', resolve));
    try {
      await vi.waitFor(() => expect(readFileSync(started, 'utf8').trim()).not.toBe(''), { timeout: 30_000, interval: 25 });
      await new Promise(resolve => setTimeout(resolve, slow ? 200 : 1000));
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    group = Number(readFileSync(started, 'utf8'));
    expect(living(group)).toBeGreaterThan(0);
    writeFileSync(flag, '');
    await at.crew();
    await vi.waitFor(() => expect(living(group)).toBe(0), { timeout: 5000, interval: 50 });
  }, 120_000);
});

const PLAN_OF_TWO = '## Phase 1: Login\n- [ ] One\n- [ ] Two\n- [ ] Three\n\n## Phase 2: Logout\n- [ ] Four\n- [ ] Five\n- [ ] Six\n';

describe('a member works only in a worktree whose setup finished', () => {
  const workedSince = from => [...new Set(at.turns().slice(from).map(turn => turn.member))].filter(id => id !== 'reporter').sort();

  it.each([
    ['setup fails, then the next round', 'fails', 'round'],
    ['setup fails, then all fail and the owner answers', 'fails', 'answer'],
    ['Ctrl-C during setup, then the next round', 'interrupted', 'round'],
    ['the program ended during setup and was opened again', 'killed', 'round'],
    ['setup succeeds', 'succeeds', 'round'],
  ])('when %s', async (name, how, by) => {
    at = project({ plan: PLAN_OF_TWO, mode: 'stepwise', count: 2, limits: { active: 2, total: 4 } });
    const flag = file('flag');
    const done = file('done');
    const started = file('started');
    const until = how === 'fails' ? 'exit 1' : `touch "${started}"; sleep 6; exit 1`;
    writeFileSync(path.join(at.worktree, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] },
      setup: [`case "$PWD" in */m2) [ -f "${flag}" ] || { ${until}; };; esac; basename "$PWD" >> "${done}"`] }));
    if (how === 'succeeds') writeFileSync(flag, '');
    let crew = await at.crew();
    if (how === 'fails' || how === 'succeeds') {
      expect(await send(crew)).toEqual({ status: 'continue' });
    } else {
      const stop = new AbortController();
      crew.post({ type: 'brief', brief: BRIEF });
      const first = crew.advance(stop.signal).catch(error => error);
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 30_000, interval: 50 });
      stop.abort();
      expect((await first).message).toMatch(/interrupted/);
      writeFileSync(flag, '');
      if (how === 'killed') {
        await crew.close();
        crew = await at.crew();
      }
      crew.post({ type: 'answer', text: 'Go on.' });
      await crew.advance();
    }
    writeFileSync(flag, '');
    let from = at.turns().length;
    let result;
    if (by === 'answer') {
      at.env.STANDIN_MODE = 'garbage';
      expect((await send(crew)).questions[0].question).toMatch(/^All members have failed/);
      at.env.STANDIN_MODE = 'stepwise';
      from = at.turns().length;
      crew.post({ type: 'answer', text: 'Fixed.' });
      result = await crew.advance();
    } else {
      result = await send(crew);
    }
    expect(result).toEqual({ status: 'complete' });
    const finishedSetup = readFileSync(done, 'utf8').trim().split('\n');
    expect(workedSince(from)).toEqual(['m1', 'm2']);
    for (const id of workedSince(from)) expect(finishedSetup).toContain(id);
  }, 120_000);
});

describe('a worktree setup did not finish in stays unused when it cannot be removed', () => {
  it.each([
    ['in the same program', false],
    ['after the program is opened again', true],
  ])('%s', async (name, reopen) => {
    at = project({ plan: PLAN_OF_TWO, mode: 'stepwise', count: 2, limits: { active: 2, total: 4 } });
    const flag = file('flag');
    const done = file('done');
    writeFileSync(path.join(at.worktree, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] },
      setup: [`case "$PWD" in */m2) [ -f "${flag}" ] || { git worktree lock "$PWD"; exit 1; };; esac; basename "$PWD" >> "${done}"`] }));
    let crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    writeFileSync(flag, '');
    if (reopen) {
      await crew.close();
      crew = await at.crew();
    }
    const from = at.turns().length;
    expect(await send(crew)).toEqual({ status: 'complete' });
    const finishedSetup = readFileSync(done, 'utf8').trim().split('\n');
    const worked = [...new Set(at.turns().slice(from).map(turn => turn.member))].filter(id => id !== 'reporter');
    for (const id of worked) expect(finishedSetup).toContain(id);
    expect(at.rows('members').filter(one => one.id !== 'reporter')).toHaveLength(2);
  }, 120_000);
});

describe('under fixed, the places of the profile go in order to the members that can work, and a free one is filled', () => {
  const entry = (name, model) => ({ name, provider: 'claude', model, effort: 'high', count: 1 });
  const builder = entry('builder', 'opus');
  const second = entry('second', 'sonnet');

  it.each([
    ['m1 retired, then builder and second with room for two', true, [builder, second], 2, ['opus', 'sonnet']],
    ['m1 retired, then builder and second with room for one', true, [builder, second], 1, ['opus']],
    ['m1 retired, then builder alone', true, [builder], 2, ['opus']],
    ['nobody retired, builder and second', false, [builder, second], 2, ['opus', 'sonnet']],
  ])('when %s', async (name, retired, members, active, models) => {
    at = project({ plan: PLAN_OF_TWO, mode: 'stepwise', limits: { active: 2, total: 3 }, ...(retired && { staffing: 'self' }) });
    if (!retired) editProfile(profile => { profile.members = [builder, second]; profile.reporter = 'builder'; });
    const undo = retired ? handOver() : () => {};
    const crew = await at.crew();
    expect(await send(crew)).toEqual({ status: 'continue' });
    undo();
    editProfile(profile => {
      profile.staffing = 'fixed';
      profile.members = members;
      profile.reporter = 'builder';
      profile.limits.active = active;
    });
    const from = at.turns().length;
    expect(await send(crew)).toEqual({ status: 'complete' });
    const ran = Object.fromEntries(at.turns().slice(from).filter(turn => turn.member !== 'reporter')
      .map(turn => [turn.member, turn.argv[turn.argv.indexOf('--model') + 1]]));
    expect(Object.values(ran).sort()).toEqual(models);
  }, 120_000);
});

describe('a member that was retired stays retired and out of later rounds, whatever becomes of its worktree', () => {
  const PLAN_OF_THREE = [1, 2, 3].map(n => `## Phase ${n}: Part ${n}\n- [ ] One ${n}\n- [ ] Two ${n}\n- [ ] Three ${n}\n`).join('\n');

  it.each([
    ['retired while prepared, then setup fails', true, 'exit 1', null],
    ['retired while prepared, then setup succeeds', true, 'true', null],
    ['retired while prepared, then Ctrl-C', true, 'sleep 20', 'interrupted'],
    ['retired while prepared, then Ctrl-C and the program opened again', true, 'sleep 20', 'reopened'],
    ['not retired and setup fails', false, 'exit 1', null],
  ])('when %s', async (name, retired, ending, stopped) => {
    at = project({ plan: PLAN_OF_THREE, mode: 'stepwise', staffing: 'self', limits: { active: 2, total: 4 } });
    const flag = file('flag');
    const said = file('said');
    const started = file('started');
    const once = file('once');
    // The first setup of m2 waits until m1 has had its say.
    writeFileSync(path.join(at.worktree, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] },
      setup: [`case "$PWD" in */m2) [ -f "${flag}" ] || { touch "${started}"; n=0; while [ ! -s "${said}" ] && [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done; ${ending}; };; esac`] }));
    const act = retired ? `crew retire m2 --reason r > "${said}" 2>&1` : `echo none > "${said}"`;
    beforeTurns(`case "$PWD" in */m1) [ -f "${once}" ] || { crew recruit --config builder --reason r --handoff h >/dev/null 2>&1 && { touch "${once}"; while [ ! -f "${started}" ]; do sleep 0.1; done; ${act}; }; };; esac`);
    let crew = await at.crew();
    if (stopped) {
      const stop = new AbortController();
      crew.post({ type: 'brief', brief: BRIEF });
      const first = crew.advance(stop.signal).catch(error => error);
      await vi.waitFor(() => expect(readFileSync(said, 'utf8')).toContain('m2'), { timeout: 30_000, interval: 50 });
      stop.abort();
      expect((await first).message).toMatch(/interrupted/);
      if (stopped === 'reopened') {
        await crew.close();
        crew = await at.crew();
      }
      crew.post({ type: 'answer', text: 'Go on.' });
      await crew.advance();
    } else {
      await send(crew);
    }
    const statusOfM2 = () => at.rows('members').find(one => one.id === 'm2').status;
    if (retired) expect(readFileSync(said, 'utf8')).toContain('"retired": "m2"');
    expect(statusOfM2()).toBe(retired ? 'retired' : 'failed');
    writeFileSync(flag, '');
    const from = at.turns().length;
    await send(crew);
    const worked = [...new Set(at.turns().slice(from).map(turn => turn.member))].filter(id => id !== 'reporter').sort();
    expect(worked).toEqual(retired ? ['m1'] : ['m1', 'm2']);
    if (retired) expect(statusOfM2()).toBe('retired');
  }, 120_000);
});
