import { describe, expect, it } from 'vitest';
import { overlap, pathProblem } from '../src/board/paths.js';

const none = [];

describe('path overlap', () => {
  it.each([
    ['equal files', ['src/a.js'], ['src/a.js'], 'src/a.js'],
    ['equal folders', ['src/a/'], ['src/a/'], 'src/a/'],
    ['a file in a folder', ['src/a/x.js'], ['src/a/'], 'src/a/x.js'],
    ['a folder around a file', ['src/'], ['docs/x.md', 'src/b.js'], 'src/'],
    ['a folder in a folder', ['src/a/b/'], ['src/a/'], 'src/a/b/'],
    ['the whole repository', ['./'], ['docs/x.md'], './'],
    ['a folder written without its slash', ['src/a'], ['src/a/'], 'src/a'],
  ])('%s overlaps, naming the entry', (_, mine, theirs, at) => {
    expect(overlap(mine, theirs, none)).toBe(at);
  });

  it.each([
    ['similar folder names', ['src/a/'], ['src/ab/']],
    ['a name that starts like a folder', ['src/a'], ['src/ab/']],
    ['a folder and a longer name', ['src/a/'], ['src/ab.js']],
    ['two files', ['src/a.js'], ['src/b.js']],
    ['a file and a longer file name', ['src/a'], ['src/a.js']],
  ])('%s do not overlap', (_, mine, theirs) => {
    expect(overlap(mine, theirs, none)).toBeNull();
    expect(overlap(theirs, mine, none)).toBeNull();
  });

  it('never counts a shared path', () => {
    expect(overlap(['package.json', 'src/a/'], ['package.json', 'src/b/'], ['package.json'])).toBeNull();
    expect(overlap(['src/'], ['package.json'], ['package.json'])).toBeNull();
    expect(overlap(['./'], ['package.json'], ['package.json'])).toBe('./');
    expect(overlap(['package.json', 'src/a/'], ['package.json', 'src/a/x.js'], ['package.json'])).toBe('src/a/');
  });

  it.each([42, '', '/etc/hosts', '../x', 'src/../x', 'src//a', './src', 'src/*.js', 'a?.js', 'a\nb', 'x'.repeat(513)])('refuses the path %j', given => {
    expect(pathProblem(given)).toEqual(expect.any(String));
  });

  it.each(['src/a.js', 'src/a/', './', 'app/[id]/page.js', '.env.example'])('accepts %j', given => {
    expect(pathProblem(given)).toBeNull();
  });
});
