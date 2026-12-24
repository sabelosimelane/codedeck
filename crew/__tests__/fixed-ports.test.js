import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { findFixedPorts } from '../src/services/fixed-ports.js';
import { repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder;
beforeEach(() => { folder = temporaryFolder(); });
afterEach(() => folder.remove());

const search = (files, { knownPortUses = [], hostPorts = [5432], after } = {}) => {
  const root = repository(folder.root, files);
  after?.(root);
  return findFixedPorts({ root, composeFile: 'compose.yml', hostPorts, knownPortUses });
};

describe('the search for fixed ports', () => {
  it('gives file, line and port', async () => {
    expect(await search({ 'test/db.test.js': 'const a = 1;\nconst url = "localhost:5432/app";\n', '.env.example': 'PGPORT=5432\n' })).toEqual([
      { file: '.env.example', line: 1, port: 5432 },
      { file: 'test/db.test.js', line: 2, port: 5432 },
    ]);
  });

  it('leaves out Markdown, the compose file, a known use, untracked and binary files', async () => {
    expect(await search({
      'README.md': 'port 5432\n', 'docs/Setup.MD': '5432\n', 'compose.yml': '5432:5432\n',
      'ci.yml': 'port: 5432\n', 'logo.bin': '\0 5432\n',
    }, { knownPortUses: [{ path: './ci.yml', reason: 'CI runs alone' }], after: root => writeFiles(root, { 'scratch.txt': '5432\n' }) })).toEqual([]);
  });

  it('does not take a longer number or a name for the port', async () => {
    expect(await search({ 'a.txt': '15432 54321 v5432x 1.5432\n' })).toEqual([]);
  });

  it('does not take the container port of a template in crew.json for one', async () => {
    const crew = template => ({ 'crew.json': `{ "env": { "URL": "${template}" } }\n` });
    expect(await search(crew('127.0.0.1:${services.db.5432}'))).toEqual([]);
    folder.remove();
    folder = temporaryFolder();
    expect(await search(crew('127.0.0.1:5432'))).toEqual([{ file: 'crew.json', line: 1, port: 5432 }]);
  });

  it('skips a link and a file deleted from the worktree', async () => {
    expect(await search({ 'gone.txt': '5432\n' }, {
      after: root => {
        symlinkSync('/etc/hosts', path.join(root, 'link'));
        folderGit(root);
      },
    })).toEqual([]);
  });

  it('finds nothing without published ports', async () => {
    expect(await search({ 'a.txt': '5432\n' }, { hostPorts: [] })).toEqual([]);
  });
});

import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
const folderGit = root => {
  execFileSync('git', ['-C', root, 'add', 'link']);
  rmSync(path.join(root, 'gone.txt'));
};
