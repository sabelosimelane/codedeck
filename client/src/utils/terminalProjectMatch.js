function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isProjectSessionId(sessionId, projectName) {
  if (!sessionId || !projectName) return false;
  return new RegExp(`^${escapeRegExp(projectName)}-\\d+$`).test(sessionId);
}

// A coordinator launches a separate tmux session per worker turn. Only the parent owns a saved tab.
export function workerTerminalId(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const match = /^(.+-\d+)-worker-(m[1-9]\d*)-[a-f0-9]{8}$/.exec(sessionId);
  return match && { parent: match[1], member: match[2] };
}

export function doesSessionBelongToProject(session, project) {
  if (!session || !project || workerTerminalId(session.sessionId)) return false;

  return isProjectSessionId(session.sessionId, project.name)
    || session.cwd === project.path;
}
