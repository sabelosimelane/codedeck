import { afterEach, expect, it, vi } from 'vitest';
import { project } from '../test-support/project.js';

let at;
afterEach(async () => {
  vi.unstubAllEnvs();
  await at?.remove();
  at = null;
});

it('does not hand the terminal the tests were started from to the program under test', async () => {
  // A pane that has closed since: with it, a turn is refused with "Invalid tmux parent session".
  vi.stubEnv('TMUX', '/srv/tmux/default,1,0');
  vi.stubEnv('TMUX_PANE', '%999999');
  at = project();
  expect(at.env).not.toHaveProperty('TMUX');
  expect(at.env).not.toHaveProperty('TMUX_PANE');
});
