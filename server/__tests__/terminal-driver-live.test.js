import { expect, it } from 'vitest';

// Asks a real, signed-in agent about a transcript you choose, so it sends that text to its provider.
// Set CODEDECK_DRIVER_LIVE=1 with CODEDECK_DRIVER_OBJECTIVE, CODEDECK_DRIVER_TRANSCRIPT (an absolute
// path outside this repository) and CODEDECK_DRIVER_COMMAND. Nothing else is read or loaded until then.
it.skipIf(process.env.CODEDECK_DRIVER_LIVE !== '1')('replays one recorded stop with a real agent', async () => {
  const { runReplay } = await import('../terminal-driver/replay.js');
  const { skipped, decision } = await runReplay();
  expect(skipped).toBe(false);
  expect(['prompt', 'ask_owner', 'done']).toContain(decision.action);
}, 200_000);
