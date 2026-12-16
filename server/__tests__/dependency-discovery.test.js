import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { discoverDependencies, readContract } from '../pipelines/dependency-discovery.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'preflight-'));
  const write = async (file, body) => {
    const name = path.join(root, file);
    await fs.mkdir(path.dirname(name), { recursive: true });
    await fs.writeFile(name, body);
  };
  return { root, write, args: { host: 'local', roots: [root], progressFile: null, input: 'Build reports' } };
}

describe('discoverDependencies', () => {
  it.each([
    ['input', null],
    ['host', ''],
    ['roots', null],
    ['roots', []],
    ['roots', ['relative']],
    ['progressFile', ''],
    ['progressFile', '../escape.md'],
    ['progressFile', '/bad.md'],
    ['progressFile', 'missing.md'],
    ['host', 'remote'],
  ])('refuses invalid or inaccessible %s (%j)', async (key, value) => {
    const { args } = await fixture();
    await expect(discoverDependencies({ ...args, [key]: value })).rejects.toMatchObject({
      status: expect.any(Number),
    });
  });

  it('reads the linked specification, checklist, contract and test manifests in scope only', async () => {
    const { write, args } = await fixture();
    await write('docs/todos/build.md', '**Spec**: `docs/specifications/build.md`');
    await write(
      'docs/specifications/build.md',
      [
        '# Dependencies',
        '- Critical dependency: report consumer',
        '- Optional dependency: mobile',
        '## Verification',
        'Contract: contracts/report.json',
        '[Integration](../integration/build.md)',
      ].join('\n'),
    );
    await write('docs/integration/build.md', '- [ ] Verify webhook\n- [x] Done');
    await write('contracts/report.json', '{"type":"object"}');
    await write('package.json', '{}');
    await write('vitest.config.js', 'export default {}');
    const options = { ...args, progressFile: 'docs/todos/build.md', host: 'remote', fs };
    const result = await discoverDependencies(options);
    expect(result.sources).toHaveLength(6);
    expect(result.dependencies).toMatchObject([
      { label: 'report consumer', critical: true, available: false },
      { label: 'mobile', critical: false, available: false },
      { label: 'contracts/report.json', critical: true, available: true },
      { label: 'Verify webhook', critical: true, available: false },
    ]);
    expect(await discoverDependencies(options)).toEqual(result);
    await write('contracts/report.json', '{"type":"string"}');
    expect((await discoverDependencies(options)).sources).not.toEqual(result.sources);
  });

  it('keeps identical requests stable and distinguishes optional items and unproven mock files', async () => {
    const { write, args } = await fixture();
    await write('mock/report.json', '{}');
    const result = await discoverDependencies({
      ...args,
      input:
        'Dependency: scanner\nContract: mock/report.json\nContract: missing.json\nRequires a physical device',
    });
    expect(result.dependencies).toHaveLength(4);
    expect(result.dependencies.every((x) => x.critical && !x.available)).toBe(true);
    expect(new Set(result.dependencies.map((x) => x.id)).size).toBe(4);
    expect(await discoverDependencies(args)).toEqual({ dependencies: [], sources: [] });
  });

  it('refuses missing linked documents, cycles, and unsafe fields', async () => {
    const { write, args } = await fixture();
    for (const input of [
      '[Spec](bad.md)',
      'Dependency:',
      'Dependency: password=example',
      'Dependency: ' + 'x'.repeat(501),
    ]) {
      await expect(discoverDependencies({ ...args, input })).rejects.toMatchObject({ status: 400 });
    }
    await write('build.md', '[Spec](build.md)');
    await expect(discoverDependencies({ ...args, progressFile: 'build.md' })).rejects.toThrow(/cycle/);
  });

  it('rejects traversal, secrets, symlinks, invalid file type and oversized inputs', async () => {
    const { root, write, args } = await fixture();
    await write('v1/spec.yaml', 'type: object');
    await fs.symlink(path.join(root, 'v1'), path.join(root, 'alias'));
    await write('large.json', ' '.repeat(1048577));
    await write('empty.json', '');
    for (const name of [
      null,
      '',
      '../bad.json',
      'v1',
      '.env',
      'private-key.json',
      'v1/../v1/spec.yaml',
      'alias/spec.yaml',
      'large.json',
      'empty.json',
    ]) {
      await expect(readContract({ ...args, path: name })).rejects.toMatchObject({ status: 400 });
    }
    expect(await readContract({ ...args, path: 'v1/spec.yaml' })).toMatchObject({
      path: 'v1/spec.yaml',
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
});

it('ignores navigation back to an ancestor, reads an explicit dependency manifest and keeps rollout checks optional', async () => {
  const { args, write } = await fixture();
  await write('docs/todos/report.md', '**Spec**: `docs/specifications/report.md`');
  await write(
    'docs/specifications/report.md',
    '[Phased todo](../todos/report.md)\n[Integration checklist](../integration/report.md)',
  );
  await write(
    'docs/integration/report.md',
    '[Report specification](../specifications/report.md)\n**Tracking — not a phase gate**\n- [ ] Check device',
  );
  await write(
    'package.json',
    JSON.stringify({ scripts: { test: 'example' }, dependencies: { report: 'file:missing' } }),
  );
  const result = await discoverDependencies({ ...args, progressFile: 'docs/todos/report.md' });
  expect(result.dependencies).toMatchObject([
    { label: 'Check device', critical: false },
    { label: 'report', critical: true, available: false },
  ]);
});

it('rejects mock-only proof, malformed contracts and path references that might expose secrets', async () => {
  const { args, write } = await fixture();
  await write('mock.json', '{}');
  await write('invalid.json', '{');
  for (const path of ['mock.json', 'invalid.json', 'keys.json']) {
    await expect(readContract({ ...args, path })).rejects.toMatchObject({ status: 400 });
  }
});

it('does not turn a paragraph about implementation policy into a missing dependency', async () => {
  const { args } = await fixture();
  const result = await discoverDependencies({
    ...args,
    input: 'Require proof for each fixture. ' + 'word '.repeat(120),
  });
  expect(result.dependencies).toEqual([]);
});
