import path from 'path';
import { fileURLToPath } from 'url';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const zshWrapperDir = path.join(serverDir, 'shell', 'zsh');
const NODE_WATCH_INTERNAL_ENV_KEYS = ['WATCH_REPORT_DEPENDENCIES'];

export function stripNodeWatchEnvironment(env) {
  for (const key of NODE_WATCH_INTERNAL_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

// A backend started from inside a Claude Code session (for example a restart run by an agent)
// inherits that session's variables. Passed on to terminals they tag every Claude started there
// as a child of that session (CLAUDE_CODE_ENTRYPOINT=claude-desktop) and point it at the
// session's messaging socket. User settings such as CLAUDE_CONFIG_DIR are kept.
const CLAUDE_HOST_ENV_KEYS = new Set(['CLAUDECODE', 'AI_AGENT', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT']);
const CLAUDE_HOST_ENV_PREFIXES = ['CLAUDE_CODE_', 'CLAUDE_AGENT_SDK_', 'CLAUDE_PREVIEW_'];

export function isClaudeHostEnvironmentKey(key) {
  return CLAUDE_HOST_ENV_KEYS.has(key) || CLAUDE_HOST_ENV_PREFIXES.some(prefix => key.startsWith(prefix));
}

export function stripClaudeHostEnvironment(env) {
  for (const key of Object.keys(env)) {
    if (isClaudeHostEnvironmentKey(key)) delete env[key];
  }
  return env;
}

export function buildShellEnv(shellPath, baseEnv = process.env) {
  const env = stripClaudeHostEnvironment(stripNodeWatchEnvironment({ ...baseEnv, TERM: 'xterm-256color' }));
  const shellName = path.basename(shellPath || '');

  if (shellName !== 'zsh') return env;

  const userZdotdir = baseEnv.USER_ZDOTDIR || baseEnv.ZDOTDIR || baseEnv.HOME;
  return {
    ...env,
    USER_ZDOTDIR: userZdotdir,
    ZDOTDIR: zshWrapperDir,
  };
}
