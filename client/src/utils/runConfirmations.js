import { isDevelopmentStep } from '../../../shared/pipeline-definitions.mjs';

// What the owner is asked before an action on a run, shared by the desktop's task view and the phone.

/** What Resume says it will do. */
export function resumeConfirmation(run, step) {
  if (!step?.sessionId) return `Resume ${run.workflowName}? ${step.name} starts in a new terminal.`;
  if (run.host === 'local' && !run.developmentOptOut && step.kind === 'node' && isDevelopmentStep(step)) {
    return `Resume ${run.workflowName}? ${step.name} uses the assignment shown in Change team. `
      + `If the agent changes, it starts in a different terminal. Otherwise its current session is cleared before restarting the step.`;
  }
  return `Resume ${run.workflowName}? The agent in ${step.sessionId} is cleared and ${step.name} starts again there. `
    + 'If its agent has exited, it is started again there. A new terminal is opened only if that one was closed.';
}

/** What Close run (or cleaning up a run's own worktree) says it will do. */
export function cleanupConfirmation(run) {
  if (run.worktree?.state === 'external') {
    return `Close ${run.workflowName}? Its terminals are closed and the run leaves the screen. The task and its files remain available.`;
  }
  return `Clean up the worktree for ${run.workflowName}? This removes the run's worktree and closes its terminals.`;
}
