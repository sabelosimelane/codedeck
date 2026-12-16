import { it, expect } from 'vitest';
import { journeyUi } from './helpers/quality-journey.js';

it('A14 bundles real preflight, launch and linked-finding controls for an isolated page', async () => {
  const code = await journeyUi();
  expect(code).toContain('Rescan dependencies');
  expect(code).toContain('Linked findings');
  expect(code).toContain('/runs/preflight');
  expect(code).toContain('quality/links');
});
