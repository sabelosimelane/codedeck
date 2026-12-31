import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { isModel, demand } from '../guard.js';
import { isSession } from './cursor-stream.js';
export { read } from './cursor-stream.js';

export const command = 'cursor-agent';
export const newConversationId = () => null;
export const env = () => ({});
export const totals = { tokens: false, cost: false };
// Native Cursor supplies effort through model variants, not a standalone CLI flag.
export const efforts = [];
export const note = 'may start its own';

function query(flag, variables) {
  return new Promise((resolve, reject) => {
    execFile(command, [flag], { env: variables, timeout: flag === '--help' ? 3000 : 9000 }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') reject(new Error('Cursor CLI is not installed on PATH'));
      else if (error && /authentication required/i.test(stderr)) reject(new Error('Cursor sign-in required'));
      else if (error) reject(new Error('Cursor could not run ' + flag));
      else resolve(stripVTControlCharacters(stdout));
    });
  });
}

// The unified installer can replace both "agent" and "cursor-agent" with Grok Build.
// Reject the wrong binary before passing a task, a member environment or a saved chat ID.
export async function preflight({ PATH, HOME }) {
  const help = await query('--help', { PATH, HOME });
  if (/Grok Build|Usage: grok\b/i.test(help)) {
    throw new Error('cursor-agent opens Grok Build on this machine. Select Grok Build or put native Cursor first on PATH.');
  }
  demand(/^Usage: cursor-agent\b/m.test(help) && /Start the Cursor Agent/.test(help),
    'Expected the native Cursor CLI on PATH');
}

export async function models() {
  await preflight(process.env);
  const lines = (await query('--list-models', process.env)).split(/\r?\n/).map(line => line.trim());
  const header = lines.indexOf('Available models');
  demand(header >= 0, 'Cursor returned an invalid model list');
  const names = [];
  for (const line of lines.slice(header + 1)) {
    if (line.startsWith('Tip:')) break;
    if (!line) continue;
    const name = line.split(/\s+/, 1)[0];
    demand(isModel(name), 'Cursor returned an invalid model ID');
    names.push(name);
  }
  demand(names.length, 'Cursor returned no models');
  return names;
}

export function args({ model, effort, conversationId, resume }) {
  demand(isModel(model), 'cursor: invalid model');
  demand(effort === null, 'cursor: effort must be null');
  demand(typeof resume === 'boolean', 'cursor: resume must be a boolean');
  demand(resume ? isSession(conversationId) : conversationId === null,
    'cursor: invalid conversationId for this turn');
  return ['--print', '--output-format', 'stream-json', '--model', model, '--force', '--trust',
    ...(resume ? ['--resume', conversationId] : [])];
}
