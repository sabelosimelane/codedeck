import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBoundary } from '../../scripts/check-crew-boundary.mjs';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tree(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'boundary-'));
  roots.push(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  return root;
}

describe('the boundary check', () => {
  it('passes a clean tree, with the word only in the files that may hold it', () => {
    const root = tree({
      'server/index.js': "import './agent-profiles/index.js';\n// screws and screwed are other words\n",
      'server/agent-profiles/index.js': "import * as crew from './crew.js';\n",
      'server/agent-profiles/crew.js': "export const id = 'crew';\n",
      'server/__tests__/crew-profile.test.js': "// crew\n",
      'server/__tests__/crew-live.test.js': "// codedeck-crew\n",
      'shared/component-performance.mjs': '// crew metrics',
      'server/__tests__/component-api.test.js': '// crew metrics',
      'server/__tests__/component-performance.test.js': '// crew metrics',
      'server/__tests__/attribution-premises.test.js': '// crew assignment test fixture',
      'server/pipelines/component-performance.js': '// crew metrics',
      'client/src/components/pipelines/builder/ComponentPerformance.jsx': '// Crew',
      'client/src/components/pipelines/builder/__tests__/ComponentPerformance.test.jsx': '// Crew',
      'shared/crew-performance.mjs': '// crew metrics',
      'server/__tests__/crew-performance.test.js': '// crew performance',
      'client/src/components/pipelines/builder/WorkflowPerformance.jsx': '// Crew',
      'client/src/components/pipelines/builder/CrewPerformance.jsx': '// Crew',
      'client/src/components/pipelines/builder/__tests__/CrewPerformance.test.jsx': '// Crew',
      'client/e2e/workflow-performance.mjs': '// Crew',
      'server/README.md': 'the crew\n',
      'client/src/app.jsx': 'export default 1;\n',
      'shared/thing.mjs': 'export const a = 1;\n',
      'crew/src/a.js': "import './b.js';\nimport path from 'node:path';\n// the server and the client\n",
      'crew/src/b.js': '',
    });
    expect(checkBoundary(root)).toEqual([]);
  });

  it.each([
    ['a static import', "import { a } from '../../shared/a.mjs';\n"],
    ['a re-export', "export * from '../../server/db.js';\n"],
    ['a dynamic import', "const a = await import('../../client/src/a.js');\n"],
    ['a require', "const a = require('../../server/db.js');\n"],
    ['a template import', 'const a = await import(`../../server/${1}.js`);\n'],
    ['a package name', "import 'codedeck-server/db.js';\n"],
  ])('refuses %s from crew/ into the application', (_what, source) => {
    expect(checkBoundary(tree({ 'crew/src/a.js': source }))).toEqual([expect.stringMatching(/^crew\/src\/a\.js:1 {2}B1 /)]);
  });

  it.each(['server/a.js', 'client/src/a.jsx', 'shared/a.mjs'])('refuses an import from %s into crew/', (file) => {
    const up = '../'.repeat(file.split('/').length - 1);
    const problems = checkBoundary(tree({ [file]: `import '${up}crew/src/a.js';\n` }));
    expect(problems).toContainEqual(expect.stringContaining(`${file}:1  B2 `));
  });

  it('refuses an import of the crew package by name', () => {
    expect(checkBoundary(tree({ 'server/a.js': "import 'codedeck-crew';\n" })))
      .toContainEqual(expect.stringContaining('server/a.js:1  B2 '));
  });

  it.each([
    ['server/pipelines/engine.js', '// is this a crew?\n'],
    ['server/a.js', 'const isCrew = false;\n'],
    ['client/src/a.css', '.crew-panel {}\n'],
    ['shared/a.json', '{"command":"codedeck-crew"}\n'],
    ['server/__tests__/other.test.js', "const CREW_TOKEN = 1;\n"],
  ])('refuses the word in %s', (file, content) => {
    expect(checkBoundary(tree({ [file]: content }))).toEqual([expect.stringContaining(`${file}:1  B3 `)]);
  });

  it('reports a source file it cannot parse instead of passing it', () => {
    expect(checkBoundary(tree({ 'crew/src/a.js': 'import (' }))).toEqual([expect.stringMatching(/^crew\/src\/a\.js {2}could not be checked: /)]);
  });

  it('refuses a root that is not an absolute path', () => {
    expect(() => checkBoundary('relative')).toThrow(/absolute/);
  });

  it('passes on this repository', () => {
    expect(checkBoundary(path.resolve(repository))).toEqual([]);
  });

  it('runs both premise suites in CI with a single worker per workspace', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8'));
    for (const workspace of ['crew', 'server']) {
      expect(scripts['test:premises']).toContain(`--workspace=${workspace} -- vitest run --maxWorkers=1 premises.test.js`);
    }
    expect(scripts['test:premises']).toContain('pipeline-run-store.test.js');
    expect(readFileSync(path.join(repository, '.github/workflows/ci.yml'), 'utf8')).toContain('npm run test:premises');
  });

  it('runs as npm run check:crew, and in CI beside check:catches', () => {
    const manifest = JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8'));
    expect(manifest.scripts['check:crew']).toBe('node scripts/check-crew-boundary.mjs');
    expect(readFileSync(path.join(repository, '.github/workflows/ci.yml'), 'utf8')).toMatch(/npm run check:catches\n\s+- run: npm run check:crew\n/);
    const run = spawnSync(process.execPath, [path.join(repository, 'scripts/check-crew-boundary.mjs')], { encoding: 'utf8' });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
    expect(run.stdout).toMatch(/check-crew-boundary: .*no crossing/);
  });
});
