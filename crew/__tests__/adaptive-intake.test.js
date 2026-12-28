import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BIN, project } from '../test-support/project.js';
import { profile } from '../test-support/profile.js';
import { writeFiles } from '../test-support/repo.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const flags = ['--brief', 'brief.md', '--profile', 'standard', '--auto-checks'];
const adaptiveFlags = (intent = 'deliver') => [...flags, '--policy', 'adaptive-v1', '--intent', intent];
const finishedPhase = '## Phase 1: Login\n- [x] Add the form\n';
const laterPhase = '## Phase 3: Billing\n- [ ] Add receipts\n';
const phased = finishedPhase + '## Phase 2: Logout\n- [ ] Add the button\n' + laterPhase;
let at;
afterEach(async () => { await at?.remove(); at = null; });

function setup({ intent = 'deliver', texts = ['Edit the label'], progressFile = null, staffing = 'self', mode = 'adaptive', plan = finishedPhase, active = 1 } = {}) {
  at = project({ staffing, mode, plan, count: active, limits: { active } });
  const file = '.codedeck/runs/1234abcd/obligations.json';
  const obligations = texts.map((text, index) => ({
    id: `O${index + 1}`, text, occurrence: 1, phase: progressFile ? 2 : null,
    source: { path: progressFile ?? 'request', digest: hash(progressFile ? plan : texts.join('\n')), line: progressFile ? 4 : index + 1, section: progressFile ? 'Logout' : null },
  }));
  const contents = JSON.stringify({ version: 1, intent, progressFile, obligations }) + '\n';
  writeFiles(at.worktree, {
    [file]: contents,
    'brief.md': `Work on this request.\nOBLIGATIONS ${file} sha256=${hash(contents)}\n`,
    '.codedeck/runs/1234abcd/plan.md': '## Phase 1: Internal\n- [ ] Ignore this unrelated item\n',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
  });
}

it.each([
  ['small edit', { texts: ['Edit the label'] }, 0, 1],
  ['diagnosis', { intent: 'diagnose', texts: ['Explain the missing button'] }, 0, 1],
  ['grouped defect list', { texts: ['Fix the missing label', 'Fix the duplicate button'] }, 0, 2],
  ['first open phase', { plan: phased, progressFile: 'docs/todo.md', texts: ['Add the button'] }, 3, 1],
])('completes a %s with one builder session and no separate split turn', (_name, options, exit, count) => {
  setup(options);
  const result = at.run(adaptiveFlags(options.intent));
  expect(result.status, result.stdout + result.stderr).toBe(exit);
  expect(at.rows('crew_runs')[0].project_config.checks.piece).toContain('npm test');
  expect(at.turns().map(turn => turn.member)).toEqual(['m1', 'reporter']);
  const [builder, reporter] = at.turns();
  expect(builder.argv).toContain('--session-id');
  expect(builder.holds).toBe('split');
  expect(builder.prompt).toMatch(/same turn/);
  expect(builder.prompt).toMatch(/attachment.*data/i);
  expect(builder.prompt).not.toMatch(/recruit new members|two independent development pieces/i);
  const merged = at.rows('events').filter(event => event.kind === 'merged').map(event => event.subject);
  expect(merged).toEqual(Array.from({ length: count }, (_, index) => `P${index + 1}`));
  if (options.intent === 'diagnose') {
    for (const turn of [builder, reporter]) expect(turn.prompt).toMatch(/cause, evidence and scope/);
    expect(at.rows('events').filter(event => event.kind === 'merged_path')).toEqual([]);
    expect(existsSync(path.join(at.worktree, 'src'))).toBe(false);
    expect(at.rows('pieces').find(piece => piece.id === 'P1').summary).toMatch(/Cause:.*Evidence:.*Scope:/);
  } else {
    for (let number = 1; number <= count; number += 1) expect(at.read(`src/T${number}/P${number}.txt`)).toBe(`P${number}\n`);
  }
  expect(at.read('docs/todo.md')).toBe(options.progressFile ? phased.replace('[ ] Add the button', '[x] Add the button') : finishedPhase);
}, 30_000);

it('adopts the interrupted round with its first profile and retains it through the next round', async () => {
  setup({ mode: 'adaptive-interrupted' });
  const child = spawn(process.execPath, [BIN, 'run', ...adaptiveFlags()], { cwd: at.worktree, env: at.env, stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', (_code, signal) => resolve(signal)));
  try {
    await vi.waitFor(() => expect(existsSync(at.env.STANDIN_LOG + '.adaptive-claimed')).toBe(true), { timeout: 8000 });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const first = at.rows('crew_runs')[0];
  expect(first.profile).toMatchObject({ staffing: 'self', limits: { active: 1 } });
  writeFiles(at.home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard: profile() } }) });
  for (let round = 1; round <= 2; round += 1) {
    const result = at.run(adaptiveFlags());
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(at.rows('crew_runs')[0]).toMatchObject({ id: first.id, round, profile: first.profile });
  }
  expect(new Set(at.turns().filter(turn => turn.member !== 'reporter').map(turn => turn.member))).toEqual(new Set(['m1']));
}, 45_000);

it('refuses an adaptive launch with a fixed profile before dispatch', () => {
  setup({ staffing: 'fixed' });
  const result = at.run(adaptiveFlags());
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/profile.*self/i);
  expect(at.turns()).toEqual([]);
});

it.each([
  [['--policy', 'adaptive-v1'], /intent/],
  [['--intent', 'deliver'], /policy/],
  [['--policy', 'other-v1', '--intent', 'deliver'], /adaptive-v1/],
  [['--policy', 'adaptive-v1', '--intent', 'review'], /diagnose/],
])('refuses invalid adaptive CLI values %j before dispatch', (args, message) => {
  setup();
  const result = at.run([...flags, ...args]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(message);
  expect(at.turns()).toEqual([]);
});

it('requires automatic check discovery when the policy and intent are supplied', () => {
  setup();
  const result = at.run(adaptiveFlags().filter(flag => flag !== '--auto-checks'));
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/--auto-checks/);
  expect(at.turns()).toEqual([]);
});

it('keeps the automatic pair when no policy is selected', () => {
  setup({ staffing: 'fixed', active: 2, mode: 'dispatch', plan: '## Phase 1: Form\n- [ ] API\n- [ ] Form\n- [ ] Button\n- [ ] Integrate\n' });
  writeFiles(at.worktree, { 'brief.md': 'Build the first phase of docs/todo.md.\n' });
  const result = at.run(flags);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(new Set(at.turns().filter(turn => turn.member !== 'reporter').map(turn => turn.member))).toEqual(new Set(['m1', 'm2']));
  expect(at.turns()[0].prompt).toMatch(/two independent development pieces/);
}, 30_000);
