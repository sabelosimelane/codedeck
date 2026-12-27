// @vitest-environment node
import { expect, it } from 'vitest';

it('runs pure helpers without installing a browser environment', () => {
  expect(globalThis).not.toHaveProperty('window');
  expect(globalThis).not.toHaveProperty('document');
});
