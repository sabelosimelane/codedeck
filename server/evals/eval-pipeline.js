import { computeActions } from '../pipelines/run-machine.js';

export function createEvalPipeline({ runStore, engine, closeSession }) {
  async function stop(id) {
    const run = runStore.get(id);
    if (run && computeActions(run).stop) await engine.stop(id);
  }

  async function closeTerminals(id) {
    const run = runStore.get(id);
    if (!run) return;
    const ids = new Set(run.steps.flatMap((step) => [step.sessionId, ...step.priorSessionIds]).filter(Boolean));
    const results = await Promise.allSettled([...ids].map((sessionId) => closeSession(sessionId)));
    const failures = results.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);
    if (failures.length) throw new AggregateError(failures, `Could not close terminals for eval pipeline ${id}`);
  }

  return {
    startRun({ runId, purpose, taskId, project, homePath, worktreePath, definition }) {
      if (purpose !== 'eval' || taskId !== null) throw new Error(`eval pipeline ${runId}: expected eval purpose and no task`);
      const { id } = runStore.create({
        id: runId, requestId: `eval-${runId}`, purpose, taskId, project, homePath, worktreePath, definition,
        workflowId: definition.workflowId, host: 'local', input: 'Role evaluation',
        status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
        steps: definition.steps.map(() => ({
          status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0,
          roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0,
        })),
        worktreeBranch: 'main', worktreeState: 'external', worktreeDetail: null, baseCommit: null,
        inputRequest: null, finishedAt: null,
      });
      const measuredIndex = definition.steps.length - 1;
      let markStepStart;
      const stepStart = new Promise((resolve) => { markStepStart = resolve; });
      let pause = null;
      let acceptedSignal = null;
      let workObserved = false;
      let stopping = null;
      const unsubscribe = engine.observeEvalRun(id, (run, audit) => {
        if (run.currentStepIndex === measuredIndex) {
          if (run.steps[measuredIndex].startedAt !== null) markStepStart();
          if (audit?.kind === 'signal_accepted') acceptedSignal = audit.detail;
          if (audit?.kind === 'work_observed') workObserved = true;
          if (audit?.kind === 'agent_restarted') workObserved = false;
        }
        if (run.status === 'needs_input' && pause === null) {
          pause = run;
          stopping = Promise.resolve().then(() => stop(id));
          stopping.catch(() => {
            // Awaited after the engine settles, where a failed stop is thrown; this only keeps the rejection from counting as unhandled until then.
          });
        }
      });
      const settled = Promise.resolve().then(() => engine.start(id)).then(async () => {
        if (stopping) await stopping;
        const run = runStore.get(id);
        const step = run.steps[measuredIndex];
        return {
          status: run.status, signal: ['CONTINUE', 'COMPLETE'].includes(acceptedSignal) ? acceptedSignal : null,
          setupFailed: measuredIndex > 0 && run.steps[0].status !== 'complete',
          askedOwner: pause !== null && pause.inputRequest !== null,
          dialog: pause !== null && pause.inputRequest === null,
          stepFailed: run.status === 'error' || (run.status === 'stopped' && pause === null),
          quotaRefused: run.error?.includes('reached its usage limit') === true,
          promptTaken: workObserved || acceptedSignal !== null || pause !== null,
          interrupted: run.status === 'interrupted',
          activeMs: step.attempt === 0 ? null : step.elapsedMs,
        };
      }).finally(unsubscribe);
      return { pipelineRunId: id, stepStart, waitSettled: () => settled, stop: () => stop(id) };
    },
    closeTerminals,
    async interruptRun(id) {
      const run = runStore.get(id);
      if (!run || run.purpose !== 'eval') return;
      await stop(id);
      await closeTerminals(id);
    },
  };
}
