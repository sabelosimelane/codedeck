/** A test that holds a published port in code would silently use the shared service (Spec §6.3, 4). */
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gitOutput } from '../git.js';
import { absolute, demand, integer, text } from '../guard.js';

export async function findFixedPorts({ root, composeFile, hostPorts, knownPortUses }) {
  absolute(root, 'findFixedPorts: root');
  text(composeFile, 'findFixedPorts: composeFile');
  demand(Array.isArray(hostPorts) && Array.isArray(knownPortUses), 'findFixedPorts needs hostPorts and knownPortUses');
  if (hostPorts.length === 0) return [];
  hostPorts.forEach(port => integer(port, 'findFixedPorts: port', 1, 65535));
  const left = new Set([composeFile, ...knownPortUses.map(use => use.path)].map(file => path.normalize(file)));
  const wanted = new RegExp(`(?<![A-Za-z0-9]|\\d\\.)(${hostPorts.join('|')})(?![A-Za-z0-9])`, 'g');
  const files = (await gitOutput(root, ['ls-files', '-z'])).split('\0').filter(Boolean).sort();
  const hits = [];
  for (const file of files) {
    if (/\.md$/i.test(file) || left.has(path.normalize(file))) continue;
    const full = path.join(root, file);
    let source;
    try {
      if (!lstatSync(full).isFile()) continue;
      source = readFileSync(full, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue; // tracked, and deleted in the worktree
      throw error;
    }
    if (source.includes('\0')) continue;
    // In crew.json the number of `${services.db.5432}` is the container's port, which is not published.
    if (file === 'crew.json') source = source.replace(/\$\{services\.[^}\n]*\}/g, '');
    source.split('\n').forEach((line, index) => {
      for (const port of new Set(Array.from(line.matchAll(wanted), match => Number(match[1])))) hits.push({ file, line: index + 1, port });
    });
  }
  return hits;
}
