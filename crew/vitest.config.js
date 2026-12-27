import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    maxWorkers: 1,
    globalSetup: ['../scripts/test-git.mjs'],
    // These need Docker: `npm run test:docker`.
    exclude: [...configDefaults.exclude, '__tests__/docker/**'],
  },
});
