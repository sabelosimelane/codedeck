import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as origin from '../src/turn-origin.js';

const link = { workflowRunId: '1234abcd-9039-4d8b-aa31-e50c4cfd43ea', stepIndex: 0, attempt: 2 };
const file = '.codedeck/runs/1234abcd/handoff-brief-0-2.txt';
const body = 'REPAIR_PLAN ' + 'case '.repeat(5000);
const digest = createHash('sha256').update(body).digest('hex');
const command = 'Repair brief SHA-256: ' + digest + '\nRead ' + file + ' in full first. Follow all instructions.';
let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'crew-repair-'));
  mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('reads a linked repair in full only from the current attempt', () => {
  writeFileSync(path.join(root, file), body);
  expect(origin.repairBrief(root, command, link)).toBe(body);
  const suffix = '\n\nOwner context\n\nWorkflow: OBLIGATIONS .codedeck/runs/1234abcd/obligations.json sha256=' + digest;
  expect(origin.repairBrief(root, command + suffix, link)).toBe(body + suffix);
  expect(origin.repairBrief(root, command, null)).toBe(command);
  expect(origin.repairBrief(root, 'ordinary brief', link)).toBe('ordinary brief');
});
it.each([command.replace(digest, 'bad'), command.replace('1234abcd/', 'ffffffff/'),
  command.replace('0-2.txt', '0-1.txt'), command.replace(file, '../other')])('rejects malformed or misdirected pointer %#', value => {
  expect(() => origin.repairBrief(root, value, link)).toThrow(/repair brief/i);
});
it.each(['changed', 'symlink', 'hard link', 'oversized'])('refuses a %s payload', kind => {
  const target = path.join(root, file);
  const other = path.join(root, 'other');
  writeFileSync(other, body);
  if (kind === 'symlink') symlinkSync(other, target);
  else if (kind === 'hard link') linkSync(other, target);
  else writeFileSync(target, kind === 'changed' ? 'changed' : 'x'.repeat(1048577));
  expect(() => origin.repairBrief(root, command, link)).toThrow(/repair brief/i);
});
