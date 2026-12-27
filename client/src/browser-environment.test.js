import { expect, it } from 'vitest';

it('provides a browser with media query support by default', () => {
  const media = '(prefers-color-scheme: light)';
  expect(window.matchMedia(media)).toMatchObject({ media, matches: false });
});
