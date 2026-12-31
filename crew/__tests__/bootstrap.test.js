import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { digestOf } from '../src/board/units.js';
import { profile } from '../test-support/profile.js';
import { project } from '../test-support/project.js';
import { git, linkedWorktree, repository, writeFiles } from '../test-support/repo.js';

let at;
afterEach(async () => { await at?.remove(); at = null; });

const plan = '## Phase 0: Initialise\n- [ ] Add the form\n';
const link = { workflowRunId: randomUUID(), stepIndex: 1, attempt: 1 };
const proof = { file: 'form.test.cjs', from: '42', to: '43' };
const defaults = { autoChecks: true, adaptive: { intent: 'deliver' } };
const suppliedProfile = profile({ staffing: 'self' });

function setup({ intent = 'deliver', script = 'node --test form.test.cjs', red = proof, change = {}, skip = false } = {}) {
  at = project({ mode: 'adaptive' });
  const main = repository(at.folder.root, { 'AGENTS.md': 'Read docs.', 'docs/todo.md': plan, '.gitignore': '.codedeck/\n' }, 'new');
  const worktree = linkedWorktree(main, 'new');
  const head = git(worktree, 'rev-parse', 'HEAD');
  const file = '.codedeck/runs/1234abcd/obligations.json';
  const contents = JSON.stringify({ version: 1, intent, progressFile: 'docs/todo.md', obligations: [
    { id: 'O1', text: 'Add the form', occurrence: 1, phase: 0, source: { path: 'docs/todo.md', digest: digestOf(plan), line: 2, section: 'Initialise' } },
  ] });
  const brief = 'Build docs/todo.md\nOBLIGATIONS ' + file + ' sha256=' + digestOf(contents) + '\n';
  writeFiles(worktree, { [file]: contents });
  const seed = {
    'package.json': JSON.stringify({ scripts: { test: script } }),
    'form.cjs': 'module.exports = 6 * 7;',
    'form.test.cjs': "require('node:assert').equal(require('./form.cjs'), 42);",
    ...change,
  };
  const log = path.join(at.folder.root, 'bootstrap.log');
  const agent = new URL('../test-support/stand-in-agent.mjs', import.meta.url).href;
  at.env.STANDIN_RUN_WORKTREE = worktree;
  at.env.STANDIN_FOCUSED = '1';
  // The first invocation is the real CLI adapter in the linked task. Subsequent ones use the usual fixture.
  writeFiles(at.folder.root, {
    'bin/claude': `#!${process.execPath}
const fs = require('node:fs');
if (process.env.CREW_BOOTSTRAP_PROOF) {
  const input = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({input, argv: process.argv, cwd: process.cwd()}) + '\\n');
  if (!${skip}) {
    for (const [file, data] of Object.entries(${JSON.stringify(seed)})) fs.writeFileSync(file, data);
    fs.writeFileSync(process.env.CREW_BOOTSTRAP_PROOF, ${JSON.stringify(JSON.stringify(red))});
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: process.argv.at(-1) }));
} else import('${agent}');`,
  });
  const open = more => at.crew({ ...defaults, suppliedProfile, worktree, ...more });
  const launch = async () => {
    const crew = await open();
    crew.post({ type: 'brief', brief, link, agentPluginsOff: ['one@two'] });
    return crew.advance();
  };
  return { worktree, head, open, launch, log, brief };
}

it('runs one bootstrap, verifies it and continues with ordinary members using the supplied profile', async () => {
  const { launch, log, head, worktree, brief } = setup();
  expect(await launch()).toEqual({ status: 'complete' });
  const first = JSON.parse(readFileSync(log, 'utf8'));
  expect(first.input).toContain(brief);
  expect(first.cwd).toBe(worktree);
  expect(first.argv.join(' ')).toContain('one@two');
  expect(at.printed.join('\n')).toMatch(/red.*green/i);
  expect(at.turns().map(t => t.member)).toEqual(['m1', 'reporter']);
  expect(at.rows('crew_runs')[0].project_config.checks.piece).toEqual(['npm test']);
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
  expect(readFileSync(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Read docs.');
}, 30_000);

it('rejects an invalid supplied profile even with a valid local profile', async () => {
  at = project();
  await expect(at.crew({ suppliedProfile: profile({ skipPermissions: false }) })).rejects.toThrow(/skipPermissions/);
});

it('requires a linked brief with pinned deliver obligations and never seeds a diagnosis', async () => {
  const { open, log, brief } = setup({ intent: 'diagnose' });
  await expect(open({ adaptive: { intent: 'diagnose' } })).rejects.toThrow(/No supported test/);
  const crew = await open();
  crew.post({ type: 'brief', brief });
  await expect(crew.advance()).rejects.toThrow(/linked/);
  crew.post({ type: 'brief', brief: 'missing the pin', link });
  await expect(crew.advance()).rejects.toThrow(/OBLIGATIONS/);
  crew.post({ type: 'brief', brief, link });
  await expect(crew.advance()).rejects.toThrow(/deliver/);
  expect(existsSync(log)).toBe(false);
});

it.each([
  ['no setup', { skip: true }, /No supported test/],
  ['placeholder', { script: 'echo no test specified' }, /placeholder/],
  ['a no-op', { script: 'true' }, /red proof/],
  ['broken green check', { change: { 'form.cjs': 'module.exports = 0;' } }, /failed.*npm test/],
  ['an edited plan', { change: { 'docs/todo.md': 'Done!' } }, /changed.*docs/],
  ['missing proof fields', { red: {} }, /proof/],
  ['path traversal', { red: { ...proof, file: '../form.test.cjs' } }, /proof/],
  ['ambiguous edit', { red: { ...proof, from: 'e' } }, /proof/],
  ['missing edit', { red: { ...proof, to: '' } }, /proof/],
  ['unchanged edit', { red: { ...proof, to: '42' } }, /proof/],
])('refuses %s before admitting a member', async (_name, options, reason) => {
  const { launch } = setup(options);
  await expect(launch()).rejects.toThrow(reason);
  expect(at.turns()).toEqual([]);
  expect(at.rows('crew_runs')).toEqual([]);
}, 15_000);

it.each(['answer', 'restart'])('blocks a failed first setup after %s even when the manifest now has a test command', async retry => {
  const { open, brief, log, worktree } = setup({ script: 'true' });
  const crew = await open();
  crew.post({ type: 'brief', brief, link });
  await expect(crew.advance()).rejects.toThrow(/red proof/);
  expect(existsSync(path.join(worktree, 'package.json'))).toBe(true);
  let resumed = crew;
  if (retry === 'restart') {
    await crew.close();
    resumed = await open();
    resumed.post({ type: 'brief', brief, link: { ...link, attempt: 2 } });
  } else {
    resumed.post({ type: 'answer', text: 'Continue' });
  }
  await expect(resumed.advance()).rejects.toThrow(/First setup.*not verified/);
  expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  expect(at.turns()).toEqual([]);
  expect(at.rows('crew_runs')).toEqual([]);
}, 15_000);
