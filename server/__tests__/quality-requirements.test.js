import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  extractRequirements,
  compareRequirementSets,
} from '../pipelines/quality-requirements.js';

async function makeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-req-'));
  const write = async (file, content) => {
    const full = path.join(root, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  };
  return { root, write };
}

describe('quality-requirements', () => {
  it('extracts declared IDs, disambiguates duplicate text, and preserves IDs across moves', async () => {
    const { root, write } = await makeFixture();
    await write('docs/todos/feature.md', [
      '# Export feature',
      '**Spec**: `docs/specifications/feature.md`',
      '',
      '## Phase 1: Core',
      '- [ ] Implement export',
      '- [ ] docs/specifications/feature.md',
    ].join('\n'));
    await write('docs/specifications/feature.md', [
      '# Export specification',
      '',
      '## Acceptance Criteria',
      '- **AC-1**: Exporting a report returns valid CSV with UTF-8 BOM.',
      '- **AC-2**: Unauthorized users receive 403 without leaking row counts.',
      '- Reject empty date ranges with 400.',
      '- Reject empty date ranges with 400.',
      '',
      '## Open Questions',
      '- Should we support XLSX later?',
      '- `server/routes/export.js`',
      '- Remaining coverage warning',
      '- `export.test.js`',
    ].join('\n'));

    const first = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'Build export feature',
      progressFile: 'docs/todos/feature.md',
    });

    expect(first.coverage.status).toBe('complete');
    expect(first.requirements.map(r => r.id)).toContain('AC-1');
    expect(first.requirements.map(r => r.id)).toContain('AC-2');

    // Duplicate acceptance bullets are disambiguated by occurrence
    const dupes = first.requirements.filter(r => r.excerpt.includes('Reject empty date ranges'));
    expect(dupes).toHaveLength(2);
    expect(dupes[0].id).not.toBe(dupes[1].id);
    expect(dupes[0].occurrence).toBe(1);
    expect(dupes[1].occurrence).toBe(2);

    // Never turns filenames, headings, questions, test names, or generic coverage warnings into requirements
    const excerpts = first.requirements.map(r => r.excerpt);
    expect(excerpts.some(t => t.includes('Should we support XLSX'))).toBe(false);
    expect(excerpts.some(t => t.includes('server/routes/export.js'))).toBe(false);
    expect(excerpts.some(t => t.includes('docs/specifications/feature.md'))).toBe(false);
    expect(excerpts.some(t => t.includes('Remaining coverage warning'))).toBe(false);
    expect(excerpts.some(t => t.includes('export.test.js'))).toBe(false);

    // Stable across re-reads
    const again = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'Build export feature',
      progressFile: 'docs/todos/feature.md',
    });
    expect(again.requirements).toEqual(first.requirements);

    // Preserves IDs across document moves via explicit mapping
    await write('docs/specifications/moved.md', [
      '# Export specification (moved)',
      '## Acceptance Criteria',
      '- **AC-1**: Exporting a report returns valid CSV with UTF-8 BOM.',
      '- Reject empty date ranges with 400.',
    ].join('\n'));
    await write('docs/todos/feature.md', '**Spec**: `docs/specifications/moved.md`\n');

    const moved = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'Build export feature',
      progressFile: 'docs/todos/feature.md',
      idMapping: [{ fromSource: 'docs/specifications/feature.md', toSource: 'docs/specifications/moved.md', fromId: dupes[0].id, toId: dupes[0].id }],
      previousRequirements: first.requirements,
    });
    expect(moved.requirements.map(r => r.id)).toContain('AC-1');
    expect(moved.requirements.map(r => r.id)).toContain(dupes[0].id);
  });

  it('rejects path traversal, symlink escapes, cycles, missing mandatory files, and secret paths', async () => {
    const { root, write } = await makeFixture();
    await write('outside.txt', 'secret');
    await fs.symlink(path.join(root, 'outside.txt'), path.join(root, 'docs/escape.md')).catch(async () => {
      await fs.mkdir(path.join(root, 'docs'), { recursive: true });
      await fs.symlink(path.join(root, 'outside.txt'), path.join(root, 'docs/escape.md'));
    });

    await expect(extractRequirements({
      host: 'local', roots: [root], input: 'x', progressFile: '../outside.md',
    })).rejects.toMatchObject({ status: 400 });

    await expect(extractRequirements({
      host: 'local', roots: [root], input: 'x', progressFile: 'docs/escape.md',
    })).rejects.toMatchObject({ status: 400 });

    await expect(extractRequirements({
      host: 'local', roots: [root], input: 'x', progressFile: 'docs/missing.md',
    })).rejects.toMatchObject({ status: 400 });

    await expect(extractRequirements({
      host: 'local', roots: [root], input: 'x', progressFile: 'secrets/credentials.md',
    })).rejects.toMatchObject({ status: 400 });

    await write('docs/a.md', '**Spec**: `docs/b.md`\n');
    await write('docs/b.md', '**Spec**: `docs/a.md`\n');
    await expect(extractRequirements({
      host: 'local', roots: [root], input: 'x', progressFile: 'docs/a.md',
    })).rejects.toThrow(/cycle/i);
  });

  it.each(['review', 'other'])('reads amendment citations once from the %s spec', async entry => {
    const { root, write } = await makeFixture();
    const progressFile = 'docs/todos/review.md';
    const specs = 'docs/specifications/';
    await write(progressFile, '[Spec](../specifications/' + entry + '.md)');
    await write(specs + 'review.md', '**Amends:** [Base spec](base.md) §4');
    await write(specs + 'base.md', '| See §4. Amended by [Other spec](other.md) §4 |');
    await write(specs + 'other.md', '**Amends:** [Base specification](base.md) §4\n- AC-1: The engine retains review history.');
    const result = await extractRequirements({ host: 'local', roots: [root], input: 'work', progressFile });
    const order = entry === 'review' ? ['review', 'base', 'other'] : ['other', 'base'];
    expect(result.sources.map(source => source.path)).toEqual([progressFile, ...order.map(name => specs + name + '.md')]);
    expect(result.requirements.map(item => item.id)).toEqual(['AC-1']);
  });

  it.each([
    ['docs/specifications', '[Base specification](base.md)'],
    ['docs/specifications', '**Amends:** [Other spec](other.md)'],
    ['docs/specifications', 'Amends: [Base spec](base.md) and [Required spec](base.md)'],
    ['docs/specifications', 'Amended by [Base spec](base.md) and [Required spec](base.md)'],
    ['docs/specifications', 'Amends: [Integration](base.md)'],
    ['docs/notes', 'Amends: [Base spec](base.md)'],
  ])('keeps non-amendment and self cycles invalid %#', async (folder, citation) => {
    const { root, write } = await makeFixture();
    const progressFile = folder + '/base.md';
    await write(progressFile, '[Other spec](other.md)');
    await write(folder + '/other.md', citation);
    await expect(extractRequirements({ host: 'local', roots: [root], input: 'work', progressFile })).rejects.toThrow(/cycle/i);
  });

  it('accepts an integration checklist naming its specification and todo on plain lines', async () => {
    const { root, write } = await makeFixture();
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
    const extracted = await extractRequirements({
      host: 'local', roots: [root], input: 'work', progressFile: 'docs/todos/example.md',
    });
    expect(extracted.sources.map(source => source.path)).toEqual([
      'docs/todos/example.md', 'docs/specifications/example.md', 'docs/integration/example.md']);
    expect(extracted.requirements.map(requirement => requirement.id)).toContain('AC-1');
  });

  it('accepts a specification linking back to the todo that started the walk', async () => {
    const { root, write } = await makeFixture();
    await write('docs/todos/example.md', [
      '# Example work',
      '**Spec**: `docs/specifications/example.md`',
      '',
      '## Phase 1: Core',
      '- [ ] Ship the control',
    ].join('\n'));
    await write('docs/specifications/example.md', [
      '# Example specification',
      '',
      '[Implementation and acceptance](../todos/example.md)',
      '',
      '## Acceptance',
      '- **AC-1**: The control reports its state after a reload.',
    ].join('\n'));
    const extracted = await extractRequirements({
      host: 'local', roots: [root], input: 'work', progressFile: 'docs/todos/example.md',
    });
    expect(extracted.requirements.map(requirement => requirement.id)).toContain('AC-1');
  });

  it('models explicit missing coverage separately from an empty requirement set', async () => {
    const { root, write } = await makeFixture();
    // Free-text request with no linked spec/acceptance document -> missing coverage (not silently empty)
    const freeText = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'Make the dashboard faster',
      progressFile: null,
    });
    expect(freeText.requirements).toEqual([]);
    expect(freeText.coverage.status).toBe('missing');
    expect(freeText.coverage.reason).toMatch(/no linked specification|free-text|plan pending/i);

    // Explicit spec with no acceptance criteria -> partial/missing coverage
    await write('docs/specifications/empty.md', '# Notes\nJust background context.\n');
    const noCriteria = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'docs/specifications/empty.md',
      progressFile: null,
    });
    expect(noCriteria.requirements).toEqual([]);
    expect(noCriteria.coverage.status).toBe('missing');
  });

  it('detects omitted and weakened requirements while respecting explicit owner scope decisions', () => {
    const original = [
      { id: 'AC-1', excerpt: 'Export CSV with BOM', expected: 'Valid UTF-8 BOM CSV', applicability: 'required', critical: true, phase: 1 },
      { id: 'AC-2', excerpt: 'Reject unauthorized access with 403', expected: 'HTTP 403', applicability: 'required', critical: true, phase: 1 },
      { id: 'AC-3', excerpt: 'Support optional dark icon', expected: 'Dark icon renders', applicability: 'optional', critical: false, phase: 2 },
    ];
    const generated = [
      { id: 'AC-1', excerpt: 'Export CSV with BOM', expected: 'Valid UTF-8 BOM CSV', applicability: 'optional', critical: false, phase: 1 },
      { id: 'AC-4', excerpt: 'Log export duration', expected: 'Metric recorded', applicability: 'required', critical: false, phase: 2 },
    ];

    const diff = compareRequirementSets(original, generated, []);
    expect(diff.omissions.map(o => o.id)).toEqual(['AC-2', 'AC-3']);
    expect(diff.weakened.map(w => w.id)).toEqual(['AC-1']);
    expect(diff.added.map(a => a.id)).toEqual(['AC-4']);

    // When AC-2 is explicitly narrowed/deferred by owner decision, it is not flagged as an unexplained omission
    const diffWithOwnerDecision = compareRequirementSets(original, generated, [
      { requirementId: 'AC-2', action: 'defer', actor: 'owner', reason: 'Deferred to v2' },
    ]);
    expect(diffWithOwnerDecision.omissions.map(o => o.id)).toEqual(['AC-3']);
    expect(diffWithOwnerDecision.deferred.map(d => d.id)).toEqual(['AC-2']);
  });

  it('redacts sensitive tokens in extracted requirement text', async () => {
    const { root, write } = await makeFixture();
    await write('docs/specifications/sec.md', [
      '## Acceptance Criteria',
      '- **AC-1**: Reject bearer token sk-ant-api03-1234567890abcdef1234567890abcdef in logs.',
    ].join('\n'));
    const res = await extractRequirements({
      host: 'local',
      roots: [root],
      input: 'docs/specifications/sec.md',
      progressFile: null,
    });
    expect(res.requirements).toHaveLength(1);
    expect(res.requirements[0].excerpt).not.toContain('sk-ant-api03-1234567890abcdef1234567890abcdef');
  });
});

describe('generated plan inspection', () => {
  const runId = '1234abcd-3456-4789-8abc-def012345678';
  const notesDir = '.codedeck/runs/1234abcd';
  const plan = notesDir + '/plan.md';
  async function fixture() {
    const { root, write } = await makeFixture();
    await write(plan, '- A submitted draft remains visible.');
    const options = { roots:[root], host:'local', input:'', additionalFiles:[plan],
      generatedPlan:{ runId, notesDir, root } };
    return { root, write, options };
  }

  it('retains phase tasks in generated plan.md even without an acceptance heading', async () => {
    const { options, write } = await fixture();
    await write(plan, '## Phase 2: Delivery\n- [ ] Confirm the filter remains selected.');
    expect((await extractRequirements(options)).requirements).toMatchObject([
      {phase:2,excerpt:'Confirm the filter remains selected.'},
    ]);
  });

  it('opens only the current generated plan under its worktree and rejects unscoped or indirect reads', async () => {
    const { options, write } = await fixture();
    const result = await extractRequirements(options);
    expect(result.sources.map(x=>x.path)).toContain(plan);
    await expect(extractRequirements({...options,generatedPlan:undefined})).rejects.toThrow(/Unsafe requirement/);
    for (const other of [notesDir + '/brief.md', '.codedeck/runs/00000000/plan.md', notesDir + '/foo/../plan.md']) {
      await expect(extractRequirements({...options,additionalFiles:[other]})).rejects.toThrow(/Unsafe requirement/);
    }
    await write(plan, 'Spec: .codedeck/runs/1234abcd/brief.md');
    await expect(extractRequirements(options)).rejects.toThrow(/Unsafe requirement/);
  });

  it.each([
    ['runId', null], ['runId','1234abcd'], ['runId','ab12cd34-3456-4789-8abc-def012345678'],
    ['root',null], ['root','/other'], ['notesDir',null], ['notesDir','.codedeck/runs/00000000']
  ])('rejects invalid generated plan %s (%s)', async (field,value) => {
    const {options} = await fixture();
    await expect(extractRequirements({...options,generatedPlan:{...options.generatedPlan,[field]:value}}))
      .rejects.toThrow(/Invalid generated plan scope/);
  });

  it('rejects symlink and hard link plans even within the worktree', async () => {
    const { root, write, options } = await fixture();
    await fs.link(path.join(root, plan), path.join(root,'copy.md'));
    await expect(extractRequirements(options)).rejects.toThrow(/single regular/);
    const another = await makeFixture();
    await another.write('file.md', 'safe');
    await fs.mkdir(path.join(another.root,notesDir), {recursive:true});
    await fs.symlink(path.join(another.root,'file.md'),path.join(another.root,plan));
    await expect(extractRequirements({...options,roots:[another.root],generatedPlan:{...options.generatedPlan,root:another.root}}))
      .rejects.toThrow(/symlink/);
  });
});
