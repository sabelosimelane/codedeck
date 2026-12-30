import { describe, expect, it } from 'vitest';
import { parseTerminalLink } from './terminalLink';

describe('parseTerminalLink', () => {
  it.each(['https://example.com/a?b=1#c', 'http://localhost:43000/'])('reads %s as a URL', uri => {
    expect(parseTerminalLink(uri)).toEqual({ kind: 'url', target: uri });
  });

  it.each([
    ['file://laptop.example/tmp/handoff.md', '/tmp/handoff.md'],
    ['file:///srv/app/my%20notes.md', '/srv/app/my notes.md'],
    ['file:///srv/app/index.js#L12', '/srv/app/index.js'],
    ['file:///srv/app/index.js:12:3', '/srv/app/index.js'],
  ])('reads %s as the file it names', (uri, target) => {
    expect(parseTerminalLink(uri)).toEqual({ kind: 'file', target });
  });

  it.each(['javascript:alert(1)', 'mailto:ops@example.com', 'not a url', 'file:///srv/%E0%A4%A'])('never opens %s', uri => {
    expect(parseTerminalLink(uri)).toEqual({ kind: 'other', target: uri });
  });

  it.each([undefined, null, 7, '', ' '])('refuses %s', uri => {
    expect(() => parseTerminalLink(uri)).toThrow('Terminal link must be a non-empty string');
  });
});
