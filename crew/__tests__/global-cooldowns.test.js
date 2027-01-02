import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { insert, readRows } from '../src/board/rows.js';
import { scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';
import { temporaryFolder } from '../test-support/repo.js';

let run;
afterEach(() => { run?.folder.remove(); run = null; });

describe('global provider cooldowns across crew runs', () => {
  it('propagates an unexpired usage_limit cooldown from one crew run to a new crew run in the same db', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
    const retryAt = '2026-06-04T12:00:00.000Z';
    run = scriptedRun();
    const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver' }, now: () => new Date(nowMs) });
    const turnNo = board.startTurn(run.runId, 'm1');
    board.endTurn(run.runId, 'm1', turnNo, {
      outcome: 'usage_limit', exitCode: 3, conversationId: null, retryAt,
      tokens: null, costUsd: null, totals: { tokens: false, cost: false },
    });
    const provider = board.read(run.runId).members.find(m => m.id === 'm1').config.provider;
    expect(board.cooldowns(run.runId).get(provider)).toBe(Date.parse(retryAt));

    // A brand-new run in the same database should immediately see the global cooldown
    const otherRunId = '99999999-0000-4000-8000-000000000099';
    expect(board.cooldowns(otherRunId).get(provider)).toBe(Date.parse(retryAt));
  });

  const OTHER = '99999999-0000-4000-8000-000000000099';
  const limited = (retryAt) => {
    run = scriptedRun();
    const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver' }, now: () => new Date('2026-06-01T12:00:00.000Z') });
    board.endTurn(run.runId, 'm1', board.startTurn(run.runId, 'm1'), {
      outcome: 'usage_limit', exitCode: 3, conversationId: null, retryAt, tokens: null, costUsd: null, totals: { tokens: false, cost: false },
    });
    return board;
  };

  it('keeps a wait without an announced reset to the run that met it: that time is a guess', () => {
    const board = limited(null);
    expect(board.cooldowns(run.runId).has('claude')).toBe(true);
    expect(board.cooldowns(OTHER).size).toBe(0);
  });

  it('never shortens a shared limit on a later answer', () => {
    run = scriptedRun();
    const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver' }, now: () => new Date('2026-06-01T12:00:00.000Z') });
    // Both members were at work when the provider's limit was reached.
    const turns = ['m1', 'm2'].map(id => [id, board.startTurn(run.runId, id)]);
    for (const [index, [id, number]] of turns.entries()) {
      board.endTurn(run.runId, id, number, { outcome: 'usage_limit', exitCode: 3, conversationId: null,
        retryAt: ['2026-06-04T12:00:00.000Z', '2026-06-02T12:00:00.000Z'][index], tokens: null, costUsd: null, totals: { tokens: false, cost: false } });
    }
    expect(board.cooldowns(OTHER).get('claude')).toBe(Date.parse('2026-06-04T12:00:00.000Z'));
    expect(readRows(run.db, 'provider_cooldowns')).toHaveLength(1);
  });

  it('refuses a stored limit of a provider it does not know', () => {
    const board = limited('2026-06-04T12:00:00.000Z');
    run.db.prepare("UPDATE provider_cooldowns SET provider = 'nobody'").run();
    expect(() => board.cooldowns(OTHER)).toThrow(/provider_cooldowns row \d+: provider must be/);
  });
});

describe('codedeck-crew limits', () => {
  let user;
  afterEach(() => user?.remove());
  const invoke = (...args) => spawnSync(process.execPath, [BIN, 'limits', ...args], { env: { ...process.env, HOME: user.root }, encoding: 'utf8' });

  it('lists the limits all runs share, and clears one so that a new run can use that provider', () => {
    user = temporaryFolder();
    const file = path.join(user.root, '.codedeck-crew', 'crew.db');
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const row = { until, source_run_id: '99999999-0000-4000-8000-000000000099', updated_at: '2026-06-01T12:00:00.000Z' };
    const db = openDatabase(file);
    insert(db, 'provider_cooldowns', { provider: 'claude', ...row });
    insert(db, 'provider_cooldowns', { provider: 'codex', ...row });
    insert(db, 'provider_cooldowns', { provider: 'opencode', ...row, until: '2026-06-01T12:00:00.000Z' });
    db.close();

    expect(invoke().stdout).toBe(`claude: until ${until}\ncodex: until ${until}\n`);
    expect(invoke('--clear', 'claude')).toMatchObject({ status: 0, stdout: 'claude: cleared for new runs\n' });
    expect(invoke().stdout).toBe(`codex: until ${until}\n`);
    expect(invoke('--clear', 'claude')).toMatchObject({ status: 1, stderr: 'codedeck-crew: claude has no shared usage limit\n' });
    expect(invoke('--clear', 'nobody').stderr).toMatch(/--clear must name one of .*claude/);
    expect(invoke('--clear', 'codex').status).toBe(0);
    expect(invoke().stdout).toBe('no provider is at a shared usage limit\n');
  });
});
