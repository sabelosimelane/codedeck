/** Grok Build unified CLI. Use its named executable even when other commands point at the same installation. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isModel, demand } from '../guard.js';
import { isSession } from './cursor-stream.js';
export { read } from './cursor-stream.js';

export const command = 'grok';
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const totals = { tokens: false, cost: false };
export const newConversationId = () => randomUUID();
export const env = () => ({});

export async function models() {
  const source = await new Promise((resolve, reject) => {
    execFile(command, ['models'], { timeout: 12_000 }, (error, stdout) => {
      if (error?.code === 'ENOENT') reject(new Error('Grok Build is not installed on this machine'));
      else if (error) reject(new Error('Grok Build could not list its models'));
      else resolve(stdout);
    });
  });
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const header = lines.indexOf('Available models:');
  demand(header >= 0 && header + 1 < lines.length, 'Grok Build returned an invalid model list');
  return lines.slice(header + 1).map((line, index) => {
    const id = /^[-*]\s+(\S+)(?:\s+\(default\))?$/.exec(line)?.[1];
    demand(isModel(id), `Grok Build models[${index}] must be a model ID`);
    return id;
  });
}

export function args({ model, effort, conversationId, resume }) {
  demand(isModel(model), 'grok: model must be a model ID');
  demand(effort === null || efforts.includes(effort), 'grok: invalid effort');
  demand(typeof resume === 'boolean', 'grok: resume must be a boolean');
  // A non-UUID --resume argument can select a different conversation by title.
  demand(isSession(conversationId), 'grok: conversationId must be a UUID');
  return [
    '-p', '--output-format', 'stream-json', '--no-subagents', '--always-approve', '--model', model,
    ...(effort === null ? [] : ['--reasoning-effort', effort]), resume ? '--resume' : '--session-id', conversationId,
  ];
}
