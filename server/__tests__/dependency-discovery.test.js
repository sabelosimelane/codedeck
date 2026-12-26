import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { discoverDependencies, readContract } from '../pipelines/dependency-discovery.js';
import { reviewLaunch } from '../pipelines/launch-review.js';
import { requiredCheckIds } from '../pipelines/closure-decision.js';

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
  it('uses the linked spec for local checks, still requires their proof and keeps live checks separate', async () => {
    const { write, args } = await fixture();
    const progressFile = 'docs/todos/issues.md';
    const spec = 'docs/specifications/issues.md';
    await write(progressFile, '[Specification](../specifications/issues.md)');
    const decisions = [
      '## Dependency decisions',
      '- Local check: Job runner | Simulate revoked grant | Reject the action',
      '- Contract: contracts/jobs.json',
      '- Optional dependency: Live notification links',
      '## References',
      '[Integration checklist](../integration/issues.md)',
    ].join('\n');
    await write(spec, decisions);
    await write('contracts/jobs.json', '{"type":"object"}');
    await write('docs/integration/issues.md', '**Status**: Tracking — not a phase gate\n- [ ] Exercise live replies');
    const options = { ...args, progressFile, choices: { decisions: [], additions: [] }, identity: { revision: 1 } };
    const review = await reviewLaunch(options);
    expect(review.pendingCount).toBe(0);
    expect(review.body.decisions).toEqual([]);
    expect(review.body.dependencies).toMatchObject([
      { label: 'Job runner', source: spec + ':2', critical: true, available: true,
        check: 'Simulate revoked grant. Expected result: Reject the action' },
      { label: 'contracts/jobs.json', critical: true, available: true },
      { label: 'Live notification links', critical: false },
      { label: 'Exercise live replies', critical: false, check: 'Check after the run' },
    ]);
    expect(requiredCheckIds({ ...review, id: 'snapshot' }, [])).toEqual(
      review.body.dependencies.slice(0, 2).map(d => d.id));
    await write(spec, decisions.replace('Reject the action', 'Return 403'));
    expect((await reviewLaunch(options)).digest).not.toBe(review.digest);
    await write(spec, decisions + '\nRequired dependency: Approval to access staging');
    expect((await reviewLaunch(options)).pendingCount).toBe(1);
  });

  it('keeps a linked tracking-only checklist for after the run without asking for launch decisions', async () => {
    const { write, args } = await fixture();
    const progressFile = 'docs/todos/suggestions.md';
    const checklist = 'docs/integration/suggestions.md';
    await write(progressFile, 'Spec: docs/specifications/suggestions.md');
    await write('docs/specifications/suggestions.md', '[Integration checklist](../integration/suggestions.md)');
    await write(checklist, [
      '# Suggestions — Integration checklist',
      '**Spec:** [Suggestions](../specifications/suggestions.md)',
      '**Status:** Tracking only. No live checks have been performed as part of this specification.',
      '## Before live use',
      '- [ ] **Tester** confirms delivery',
      '## Rollout record',
      '- [ ] **Release owner** obtains separate release approval',
    ].join('\n'));
    const review = await reviewLaunch({ ...args, progressFile, choices: { decisions: [], additions: [] }, identity: { revision: 1 } });
    expect(review.pendingCount).toBe(0);
    expect(review.body.decisions).toEqual([]);
    expect(review.body.dependencies).toMatchObject([
      { label: 'Tester confirms delivery', source: checklist + ':5', available: false, critical: false, check: 'Check after the run' },
      { label: 'Release owner obtains separate release approval', source: checklist + ':7', available: false, critical: false, check: 'Check after the run' },
    ]);
  });

  it('keeps prerequisites in a tracking-only checklist blocking', async () => {
    const { write, args } = await fixture();
    const progressFile = 'docs/integration/report.md';
    await write(progressFile, [
      'STATUS: TRACKING ONLY',
      '- [ ] Check live delivery',
      '- [ ] Required dependency: Lab access',
      '- [ ] Critical dependency: Test data',
      '- [ ] Contract: missing.json',
      '## Required dependencies',
      '- [ ] Lab server',
    ].join('\n'));
    const { dependencies } = await discoverDependencies({ ...args, progressFile });
    expect(dependencies.map(d => [d.label, d.critical])).toEqual([
      ['Check live delivery', false], ['Lab access', true], ['Test data', true], ['missing.json', true], ['Lab server', true],
    ]);
  });

  it.each([
    ['docs/integration/report.md', '~~~md\nStatus: Tracking only\n~~~'],
    ['docs/integration/report.md', 'Previous status: Tracking only.'],
    ['docs/integration/report.md', 'Status: Tracking only for the last section.'],
    ['docs/integration/report.md', '## Example\nStatus: Tracking only'],
    ['docs/todos/report.md', 'Status: Tracking only\n## External checks'],
  ])('ignores tracking-only text outside the integration header (%#)', async (progressFile, text) => {
    const { args, write } = await fixture();
    await write(progressFile, text + '\n- [ ] Verify delivery');
    const { dependencies } = await discoverDependencies({ ...args, progressFile });
    expect(dependencies).toMatchObject([{ label: 'Verify delivery', critical: true }]);
  });

  it('keeps independent blockers even with a similarly named local check in a generated plan', async () => {
    const { write, args, root } = await fixture();
    const notesDir = '.codedeck/runs/ab123456';
    const progressFile = notesDir + '/plan.md';
    await write(progressFile, '## Dependency decisions\n- Local check: device | Run emulator | Opens app\n- Contract: missing.json');
    const { dependencies } = await discoverDependencies({ ...args, input: 'Required dependency: device',
      progressFile, generatedPlan: { runId: 'ab123456-1234-4123-8123-123456789012', notesDir, root } });
    expect(dependencies.map(d => [d.label, d.available])).toEqual([
      ['device', false], ['device', true], ['missing.json', false],
    ]);
  });

  it.each([
    '- Contract: notes.txt',
    '- Local check: ' + 'a'.repeat(501) + ' | Run | Opens',
    '- Local check: phone | ' + 'b'.repeat(501) + ' | Opens',
    '- Local check: phone | Run | password=example',
    '- Local check: | Run emulator | Opens app',
    '- Local check: phone | | Opens app',
    '- Local check: phone | Run emulator | ',
    '- Local check: phone | Run emulator',
    '- Local check: phone | Run emulator | Opens | app',
    '- Local check: phone | password=example | Opens app',
    '- Local check: phone | Run emulator | ' + 'x'.repeat(501),
    '- Waive: critical API',
    '- Contract:',
    '- Required dependency:',
    '- Optional dependency:',
    '- Local check: phone | Run emulator | Opens app\n- Optional dependency: phone',
  ])('rejects malformed or conflicting specification rows (%#)', async row => {
    const { args, write } = await fixture();
    await write('spec.md', '## Dependency decisions\n' + row);
    await expect(discoverDependencies({ ...args, progressFile: 'spec.md' })).rejects.toThrow(/dependency decision.*line/i);
  });

  it.each([
    ['- Local check: | Run | Valid', 'name'],
    ['- Local check: Reader | password=example | Valid', 'method'],
    ['- Local check: Reader | Run | ', 'expected result'],
    ['- Contract: notes.txt', 'contract path'],
    ['- Optional dependency: Reader\n- Required dependency: reader', 'duplicate'],
  ])('identifies the spec and invalid field without copying rejected content (%#)', async (row, field) => {
    const { args, write } = await fixture();
    await write('todo.md', 'Spec: docs/specifications/report.md');
    await write('docs/specifications/report.md', '## Dependency decisions\n' + row);
    const scan = discoverDependencies({ ...args, progressFile: 'todo.md' });
    await expect(scan).rejects.toMatchObject({
      status: 400, message: expect.stringContaining('docs/specifications/report.md'),
    });
    await expect(scan).rejects.toThrow(new RegExp(field, 'i'));
    await expect(scan).rejects.not.toThrow(/password=example/);
  });

  it('ignores example decisions in fenced code and preserves actual blockers', async () => {
    const { args, write } = await fixture();
    await write('spec.md', '~~~md\n## Dependency decisions\n- Required dependency: example\n~~~\nRequired dependency: actual');
    const { dependencies } = await discoverDependencies({ ...args, progressFile: 'spec.md' });
    expect(dependencies.map(d => d.label)).toEqual(['actual']);
  });

  it('keeps owner-only rollout notes out of local blockers without hiding explicitly required checks', async () => {
    const { args, write } = await fixture();
    await write('docs/plans/report.md', [
      '## Dependency decisions',
      '- Local check: Reader | Replay sample | Accept valid file',
      '## Owner checks',
      '- Confirm delivery (requires a physical device)',
      '- [x] Confirmed the wording (requires a test account)',
      '- Required dependency: lab account',
      '## Optional dependencies',
      '- Redis cache',
    ].join('\n'));
    const { dependencies } = await discoverDependencies({ ...args, input: 'docs/plans/report.md' });
    expect(dependencies.map(d => [d.critical, d.available])).toEqual([[true,true],[false,false],[true,false],[false,false]]);
    // Only what is left to a person is listed for the owner; an optional service is not theirs to check.
    expect(dependencies.map(d => d.check === 'Check after the run')).toEqual([false,true,false,false]);
  });

  it('names every check that is left to a person, so the owner sees them before the run starts', async () => {
    const { args, write } = await fixture();
    await write('docs/todos/report.md', [
      '## Phase 1: Send',
      '- [ ] Send the report twice and store one copy',
      '- [ ] Try the export by hand on a phone',
      '- [ ] The owner confirms the wording',
      '- [ ] Open it on a real Android phone',
      '- [x] Checked the first layout manually',
      '- [ ] Log errors in production mode',
      'Manually written notes stay as they are.',
      '## Owner checks',
      '- Look at the printed page: the logo is sharp',
      '- [ ] Listen to the reminder',
      'They are done after the run.',
      '## Session notes',
      '- Nothing here',
    ].join('\n'));
    const { dependencies } = await discoverDependencies({ ...args, progressFile: 'docs/todos/report.md' });
    expect(dependencies.map(d => [d.label, d.source.split(':').at(-1)])).toEqual([
      ['Try the export by hand on a phone', '3'],
      ['The owner confirms the wording', '4'],
      ['Open it on a real Android phone', '5'],
      ['Look at the printed page: the logo is sharp', '10'],
      ['Listen to the reminder', '11'],
    ]);
    // They never hold a start or the run, and none counts as proved.
    for (const item of dependencies) expect(item).toMatchObject({ critical: false, available: false,
      check: 'Check after the run', reason: 'Left to a person. The run does not wait for it.' });
  });

  it('does not let an example rollout annotation downgrade a required integration check', async () => {
    const { args, write } = await fixture();
    await write('docs/integration/report.md', '~~~md\nTracking — not a phase gate\n~~~\n- [ ] Verify delivery');
    const { dependencies } = await discoverDependencies({ ...args, progressFile: 'docs/integration/report.md' });
    expect(dependencies[0].critical).toBe(true);
  });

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

  it.each(['review', 'other'])('reads amendment citations once from the %s spec', async entry => {
    const { root, write } = await fixture();
    const progressFile = 'docs/todos/review.md';
    const specs = 'docs/specifications/';
    await write(progressFile, '[Spec](../specifications/' + entry + '.md)');
    await write(specs + 'review.md', '**Amends:** [Base spec](base.md) §4');
    await write(specs + 'base.md', '| See §4. Amended by [Other spec](other.md) §4 |');
    await write(specs + 'other.md', '**Amends:** [Base specification](base.md) §4\n- Optional dependency: Test service');
    const result = await discoverDependencies({ host: 'local', roots: [root], input: 'work', progressFile });
    const order = entry === 'review' ? ['review', 'base', 'other'] : ['other', 'base'];
    expect(result.sources.map(source => source.path)).toEqual([progressFile, ...order.map(name => specs + name + '.md')]);
    expect(result.dependencies.map(item => item.label)).toEqual(['Test service']);
  });

  it.each([
    ['docs/specifications', '[Base specification](base.md)'],
    ['docs/specifications', '**Amends:** [Other spec](other.md)'],
    ['docs/specifications', 'Amends: [Base spec](base.md) and [Required spec](base.md)'],
    ['docs/specifications', 'Amended by [Base spec](base.md) and [Required spec](base.md)'],
    ['docs/specifications', 'Amends: [Integration](base.md)'],
    ['docs/notes', 'Amends: [Base spec](base.md)'],
  ])('keeps non-amendment and self cycles invalid %#', async (folder, citation) => {
    const { root, write } = await fixture();
    const progressFile = folder + '/base.md';
    await write(progressFile, '[Other spec](other.md)');
    await write(folder + '/other.md', citation);
    await expect(discoverDependencies({ host: 'local', roots: [root], input: 'work', progressFile })).rejects.toThrow(/cycle/i);
  });

  it('accepts an integration checklist naming its specification and todo on plain lines', async () => {
    const { write, args } = await fixture();
    await write('docs/todos/example.md', '**Spec**: `docs/specifications/example.md`\n');
    await write('docs/specifications/example.md', [
      '[Delivery plan](../todos/example.md) · [Integration checklist](../integration/example.md)',
      '',
      '## Acceptance',
      '- **AC-1**: The control reports its state after a reload.',
    ].join('\n'));
    await write('docs/integration/example.md', [
      '**Spec:** docs/specifications/example.md',
      '**Todo:** docs/todos/example.md',
      '',
      '- [ ] Exercise live replies',
    ].join('\n'));
    const result = await discoverDependencies({ ...args, progressFile: 'docs/todos/example.md' });
    expect(result.sources.map(source => source.path)).toEqual([
      'docs/todos/example.md', 'docs/specifications/example.md', 'docs/integration/example.md']);
    expect(result.dependencies).toMatchObject([{ label: 'Exercise live replies' }]);
  });

  it('still refuses plain references that loop between ordinary documents', async () => {
    const { write, args } = await fixture();
    await write('docs/a.md', '**Spec**: `docs/b.md`');
    await write('docs/b.md', '**Spec**: `docs/a.md`');
    await expect(discoverDependencies({ ...args, progressFile: 'docs/a.md' })).rejects.toThrow(/cycle/);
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
