import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    maxWorkers: 1,
    include: ['__tests__/docker/**/*.test.js'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
