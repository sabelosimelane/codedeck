import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    maxWorkers: 1,
    globalSetup: ['../scripts/test-git.mjs', './vitest.tmux-isolation.js'],
    // Binds every server a test starts without a host to 127.0.0.1.
    setupFiles: ['./__tests__/helpers/bind-test-servers.js'],
  },
});
