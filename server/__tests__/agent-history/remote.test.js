import { describe, expect, it, vi } from 'vitest';
import { createRemoteAgentHistory } from '../../agent-history/remote.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';

describe('createRemoteAgentHistory', () => {
  it('fetches, validates, tags records with host, and caches within TTL', async () => {
    let clock = 1000;
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({
        sources: [{ cli: 'claude', available: true }, { cli: 'codex', available: false }],
        records: [{ cli: 'claude', conversationId: UUID_1, title: 'Remote chat', firstPrompt: null, cwd: '/home/u/proj', updatedAt: 5000 }],
      }),
    }));
    const remote = createRemoteAgentHistory({
      resolveHostRunner: host => ({ hostName: host, runner: { kind: 'ssh', run } }),
      ttlMs: 30_000,
      now: () => clock,
    });

    const first = await remote.listHost('devbox', ['/home/u/proj']);
    expect(first.records).toEqual([
      { cli: 'claude', conversationId: UUID_1, title: 'Remote chat', firstPrompt: null, cwd: '/home/u/proj', updatedAt: 5000, host: 'devbox' },
    ]);
    expect(run).toHaveBeenCalledTimes(1);

    // Within TTL: served from cache
    clock += 10_000;
    const second = await remote.listHost('devbox', ['/home/u/proj']);
    expect(second).toBe(first);
    expect(run).toHaveBeenCalledTimes(1);

    // Invalidate forces re-fetch
    remote.invalidate('devbox');
    await remote.listHost('devbox', ['/home/u/proj']);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight requests for the same host and cwd set', async () => {
    let release;
    const run = vi.fn(() => new Promise(resolve => {
      release = () => resolve({ stdout: JSON.stringify({ sources: [], records: [] }) });
    }));
    const remote = createRemoteAgentHistory({
      resolveHostRunner: host => ({ hostName: host, runner: { kind: 'ssh', run } }),
    });

    const p1 = remote.listHost('devbox', ['/a', '/b']);
    const p2 = remote.listHost('devbox', ['/b', '/a']);
    release();
    await Promise.all([p1, p2]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('remote collector script', () => {
  it('lists a claude-desktop session and leaves out a workflow step session', async () => {
    const { execFileSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { REMOTE_COLLECTOR_SCRIPT } = await import('../../agent-history/remote.js');
    const { buildPrompt } = await import('../../terminal-workflow.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-collector-'));
    try {
      const cwd = '/repo/demo';
      const dir = path.join(home, '.claude/projects/-repo-demo');
      fs.mkdirSync(dir, { recursive: true });
      const row = (id, content) => JSON.stringify({ type: 'user', sessionId: id, cwd, entrypoint: 'claude-desktop', promptSource: 'typed', timestamp: '2026-01-01T00:00:00Z', message: { content } });
      fs.writeFileSync(path.join(dir, `${UUID_1}.jsonl`), row(UUID_1, 'Fix the picker'));
      const stepId = '22222222-2222-4222-8222-222222222222';
      fs.writeFileSync(path.join(dir, `${stepId}.jsonl`), row(stepId, buildPrompt('Build phase 1.', 'step-1')));
      const out = execFileSync('python3', ['-c', REMOTE_COLLECTOR_SCRIPT, JSON.stringify({ cwds: [cwd] })], { env: { ...process.env, HOME: home } });
      const records = JSON.parse(out).records.filter(r => r.cli === 'claude');
      expect(records.map(r => [r.conversationId, r.firstPrompt])).toEqual([[UUID_1, 'Fix the picker']]);
      const chats = path.join(home, '.cursor/chats/hash', stepId);
      fs.mkdirSync(chats, { recursive: true });
      fs.writeFileSync(path.join(chats, 'meta.json'), JSON.stringify({ cwd, updatedAtMs: 123, hasConversation: true, title: 'Test Run Instructions' }));
      const transcript = path.join(home, '.cursor/projects/repo-demo/agent-transcripts', stepId);
      fs.mkdirSync(transcript, { recursive: true });
      fs.writeFileSync(path.join(transcript, `${stepId}.jsonl`), JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `<user_query>${buildPrompt('Run the tests.', 'step-1')}</user_query>` }] } }));
      const again = execFileSync('python3', ['-c', REMOTE_COLLECTOR_SCRIPT, JSON.stringify({ cwds: [cwd] })], { env: { ...process.env, HOME: home } });
      expect(JSON.parse(again).records.filter(r => r.cli === 'cursor')).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
