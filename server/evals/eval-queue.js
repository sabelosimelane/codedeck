import { isWorkingEvalRun, shouldStopCase } from '../../shared/eval-results.mjs';
import { runEvalRun } from './eval-run.js';

export function createEvalQueue({ runStore, batches, pipeline, resolveCheckout, replayWorking, getSetupAgent = () => null, onError = console.error }) {
  let active = null;
  let draining = null;

  function retry(run, siblings) {
    if (run.state === 'error' && run.retryOf === null && !siblings.some((entry) => entry.retryOf === run.id)) {
      runStore.createRun({
        batchId: run.batchId, caseId: run.caseId, caseRevision: run.caseRevision, ordinal: run.ordinal, retryOf: run.id,
      });
    }
  }

  function nextRun(batch) {
    return runStore.atomic(() => {
      const runs = runStore.listRuns({ batchId: batch.id });
      for (const { caseId } of batch.cases) {
        const siblings = runs.filter((run) => run.caseId === caseId);
        if (shouldStopCase(siblings)) {
          for (const run of siblings.filter((entry) => entry.state === 'queued')) {
            runStore.updateRun(run.id, { state: 'cancelled', reason: 'cancelled' });
          }
          continue;
        }
        for (const run of siblings) retry(run, siblings);
        const queued = runStore.listRuns({ batchId: batch.id, state: 'queued' }).find((run) => run.caseId === caseId);
        if (queued) {
          runStore.updateBatch(batch.id, 'running');
          return runStore.updateRun(queued.id, { state: 'running' });
        }
      }
      runStore.updateBatch(batch.id, 'done');
      return null;
    });
  }

  async function drain() {
    for (;;) {
      const batch = runStore.oldestWorkingBatch();
      if (!batch || replayWorking()) return;
      const run = nextRun(batch);
      if (!run) {
        batches.releaseOldRepositories(batch);
        continue;
      }
      const controller = new AbortController();
      const execution = (async () => {
        try {
          let frozen;
          let homePath;
          try {
            frozen = batches.execution(batch, run);
            homePath = resolveCheckout(frozen.caseRow);
          } catch (error) {
            onError(error);
            runStore.updateRun(run.id, { state: 'error', reason: 'case_unreadable' });
            return;
          }
          await runEvalRun({
            ...frozen, runStore, runId: run.id, pipeline, homePath, project: frozen.caseRow.project,
            setupAgent: frozen.caseRow.manifest.setup ? getSetupAgent() : null,
            effort: batch.profile.effort, abortSignal: controller.signal,
          });
        } catch (error) {
          onError(error);
          const current = runStore.getRun(run.id);
          if (isWorkingEvalRun(current)) runStore.updateRun(run.id, { state: 'error', reason: 'interrupted' });
        }
      })();
      active = { batchId: batch.id, controller, execution };
      try {
        await execution;
      } finally {
        active = null;
      }
    }
  }

  return {
    tick() {
      if (!draining) draining = Promise.resolve().then(drain).finally(() => { draining = null; });
      return draining;
    },
    isWorking() {
      return active !== null || runStore.hasWorkingRun();
    },
    async stopActive(batchId) {
      if (active?.batchId !== batchId) return;
      active.controller.abort();
      await active.execution;
    },
    async recover() {
      for (const run of runStore.recoverableRuns()) {
        try {
          await pipeline.interruptRun(run.pipelineRunId ?? run.id);
        } catch (error) {
          // A terminal that cannot be closed must not keep the backend from starting or the
          // queue from going on (Spec §8.5). The persisted run is still marked interrupted.
          onError(error);
        }
        if (run.state === 'cancelled') continue;
        runStore.atomic(() => {
          const interrupted = runStore.updateRun(run.id, { state: 'error', reason: 'interrupted' });
          retry(interrupted, runStore.listRuns({ batchId: run.batchId }));
        });
      }
    },
  };
}
