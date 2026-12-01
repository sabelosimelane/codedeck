import path from 'path';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'url';
import { buildShellEnv, isClaudeHostEnvironmentKey, stripClaudeHostEnvironment, stripNodeWatchEnvironment } from '../shell-env.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const expectedZdotdir = path.join(testDir, '..', 'shell', 'zsh');

describe('buildShellEnv', () => {
  it('wraps zsh sessions with the CodeDeck zsh bootstrap directory', () => {
    const env = buildShellEnv('/bin/zsh', {
      HOME: '/Users/tester',
      ZDOTDIR: '/Users/tester/.config/zsh',
      TERM: 'screen-256color',
    });

    expect(env.TERM).toBe('xterm-256color');
    expect(env.USER_ZDOTDIR).toBe('/Users/tester/.config/zsh');
    expect(env.ZDOTDIR).toBe(expectedZdotdir);
  });

  it('leaves non-zsh shells on their normal startup path', () => {
    const env = buildShellEnv('/bin/bash', {
      HOME: '/Users/tester',
      TERM: 'screen-256color',
    });

    expect(env.TERM).toBe('xterm-256color');
    expect(env.ZDOTDIR).toBeUndefined();
    expect(env.USER_ZDOTDIR).toBeUndefined();
  });

  it('does not expose Node watch internals to terminal sessions', () => {
    const env = buildShellEnv('/bin/zsh', {
      HOME: '/Users/tester',
      PATH: '/usr/local/bin:/usr/bin',
      WATCH_REPORT_DEPENDENCIES: '1',
    });

    expect(env).not.toHaveProperty('WATCH_REPORT_DEPENDENCIES');
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin');
  });

  it('removes Node watch internals from the backend process environment', () => {
    const env = {
      PATH: '/usr/local/bin:/usr/bin',
      WATCH_REPORT_DEPENDENCIES: '1',
    };

    expect(stripNodeWatchEnvironment(env)).toBe(env);
    expect(env).not.toHaveProperty('WATCH_REPORT_DEPENDENCIES');
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin');
  });
});

describe('stripClaudeHostEnvironment', () => {
  it('drops the variables a Claude host session exports to its children and keeps the rest', () => {
    const env = stripClaudeHostEnvironment({
      PATH: '/usr/bin',
      HOME: '/Users/tester',
      CLAUDECODE: '1',
      AI_AGENT: 'claude-code_agent',
      CLAUDE_PID: '123',
      CLAUDE_EFFORT: 'medium',
      CLAUDE_PLUGIN_DATA: '/tmp/plugin',
      CLAUDE_PREVIEW_CLASSIFIER_FLOOR: '1',
      CLAUDE_AGENT_SDK_VERSION: '0.1.0',
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      CLAUDE_CODE_SESSION_ID: 'abc',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock',
      CLAUDE_CONFIG_DIR: '/Users/tester/.claude-alt',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/tester', CLAUDE_CONFIG_DIR: '/Users/tester/.claude-alt' });
  });

  it('is applied to terminal shell environments', () => {
    const env = buildShellEnv('/bin/bash', { HOME: '/Users/tester', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDECODE: '1' });
    expect(env).not.toHaveProperty('CLAUDE_CODE_ENTRYPOINT');
    expect(env).not.toHaveProperty('CLAUDECODE');
  });
});

describe('isClaudeHostEnvironmentKey', () => {
  it('names host-session keys only', () => {
    expect(isClaudeHostEnvironmentKey('CLAUDE_CODE_ENTRYPOINT')).toBe(true);
    expect(isClaudeHostEnvironmentKey('CLAUDECODE')).toBe(true);
    expect(isClaudeHostEnvironmentKey('CLAUDE_CONFIG_DIR')).toBe(false);
    expect(isClaudeHostEnvironmentKey('PATH')).toBe(false);
  });
});
