import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as merges from '../src/merge.js';
import * as turns from '../src/turns.js';
import { planned } from '../test-support/board.js';
import { BRIEF, project } from '../test-support/project.js';
import { git, writeFiles } from '../test-support/repo.js';

it('dispatches independent work before draining a timed-out developer’s pending merge', async () => {
  const at = project({ count: 2 });
  const gate = Promise.withResolvers();
  let first, board, runId, queue, submission;
  const release = reason => { first ??= reason; gate.resolve(); };
  const createMerge = merges.createMerge;
  const runTurn = turns.runTurn;
  try {
    vi.spyOn(merges, 'createMerge').mockImplementation(options => {
      ({ board, runId } = options);
      queue = createMerge({ ...options, services: {
        async env(cwd) {
          if (path.basename(cwd) === 'm1') await gate.promise;
          return {};
        },
      } });
      // Whichever happens first unblocks the queue. Neither path needs a timer.
      return { ...queue, idle() { release('drain'); return queue.idle(); } };
    });
    vi.spyOn(turns, 'runTurn').mockImplementation(async options => {
      const { cwd, logFile } = options;
      const memberId = path.basename(path.dirname(logFile));
      if (memberId === 'reporter') return runTurn(options);
      const who = { memberId, runId };
      const planning = !submission;
      if (planning) {
        board.claim(who, { id: 'P0' });
        board.planAdd(who, { scope: 'phase', reason: 'independent tasks', pieces: [
          planned('form', ['T1'], ['src/form/']), planned('password', ['T2'], ['src/password/']),
        ] });
      } else {
        release(memberId);
      }
      const id = planning ? 'P1' : 'P2';
      board.claim(who, { id });
      writeFiles(cwd, { [planning ? 'src/form/a.js' : 'src/password/b.js']: id });
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', id);
      const finish = queue.finish(who, { summary: id });
      if (planning) submission = finish;
      else await finish;
      return { outcome: planning ? 'timed_out' : 'ok', conversationId: null, tokens: null, costUsd: null, exitCode: planning ? null : 0 };
    });
    const crew = await at.crew();
    crew.post({ type: 'brief', brief: BRIEF });
    const result = await crew.advance();
    await submission;
    expect(first).toBe('m2');
    expect(result.status).toBe('complete');
    expect(at.read('src/form/a.js')).toBe('P1');
    expect(at.read('src/password/b.js')).toBe('P2');
  } finally {
    gate.resolve();
    vi.restoreAllMocks();
    await at.remove();
  }
});
