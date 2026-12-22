/** Whether a phase of a run's plan is done, being built (`active`) or not started. */
export function phaseState(phase, current) {
  if (phase.tasksTotal > 0 && phase.tasksDone === phase.tasksTotal) return 'done';
  return phase.tasksDone > 0 || current ? 'active' : 'pending';
}

/** The segments of a run's phase bar, or null when the run has no counted plan. */
export function describePhaseTrack(progress) {
  if (progress?.status !== 'in_progress' && progress?.status !== 'all_done') return null;
  const { phaseCount } = progress;
  const position = progress.status === 'in_progress' ? progress.phase.position : null;
  const where = position === null ? `all ${phaseCount} ${phaseCount === 1 ? 'phase' : 'phases'}` : `phase ${position} of ${phaseCount}`;
  if (progress.phases?.length) {
    const segments = progress.phases.map(phase => {
      const current = phase.position === position;
      return { position: phase.position, state: phaseState(phase, current), fraction: phase.tasksTotal > 0 ? phase.tasksDone / phase.tasksTotal : 0, current };
    });
    const done = progress.phases.reduce((sum, phase) => sum + phase.tasksDone, 0);
    const total = progress.phases.reduce((sum, phase) => sum + phase.tasksTotal, 0);
    return { segments, words: `${done} of ${total} tasks done, ${where}` };
  }
  // An older backend sends no phase list: the phases before the current one are behind the run.
  const segments = Array.from({ length: phaseCount }, (_, index) => {
    const at = index + 1;
    if (position === null || at < position) return { position: at, state: 'done', fraction: 1, current: false };
    if (at > position) return { position: at, state: 'pending', fraction: 0, current: false };
    return { position: at, state: 'active', fraction: progress.phase.tasksTotal > 0 ? progress.phase.tasksDone / progress.phase.tasksTotal : 0, current: true };
  });
  return { segments, words: where };
}
