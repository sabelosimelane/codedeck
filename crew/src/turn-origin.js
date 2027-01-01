import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { adapterOf, PROVIDERS } from './adapters/index.js';
import { checkedPluginsOff, demand, integer, isObject, text } from './guard.js';
import { MODEL } from './profiles.js';
import { PATTERNS } from './board/rows.js';

const HEADER = 'CodeDeck workflow attempt:';
const PLUGINS = 'CodeDeck workflow plugins off:';
const FRAME = /^CodeDeck workflow attempt: run-([a-f0-9-]{36})-(0|[1-9]\d*)-([1-9]\d*)\r?\n/;
const standalone = { workflowRunId: null, stepIndex: null, attempt: null };

export function checkedLink(value) {
  demand(isObject(value) && Object.keys(value).length === 3, 'turn origin requires three workflow fields');
  const { workflowRunId, stepIndex, attempt } = value;
  demand(typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId), 'turn origin workflowRunId must be a UUID');
  integer(stepIndex, 'turn origin workflow stepIndex', 0, 32);
  integer(attempt, 'turn origin workflow attempt', 1, Number.MAX_SAFE_INTEGER);
  return { workflowRunId, stepIndex, attempt };
}

// The path comes from the linked attempt, never from free-form agent instructions.
export function repairBrief(root, brief, link) {
  if (link === null || !brief.startsWith('Repair brief SHA-256:')) return brief;
  const { workflowRunId, stepIndex, attempt } = checkedLink(link);
  const file = `.codedeck/runs/${workflowRunId.slice(0, 8)}/handoff-brief-${stepIndex}-${attempt}.txt`;
  const match = /^Repair brief SHA-256: ([a-f0-9]{64})\r?\nRead (\S+) in full first\.[^\r\n]*/.exec(brief);
  demand(match && match[2] === file, 'Invalid repair brief reference for this workflow attempt');
  const target = path.join(realpathSync(root), file);
  demand(realpathSync(target) === target, 'Unsafe repair brief path');
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    demand(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 1048576, 'Unsafe repair brief file');
    const bytes = readFileSync(fd);
    demand(createHash('sha256').update(bytes).digest('hex') === match[1], 'Changed repair brief digest');
    // The host appends owner context and pass guidance (including OBLIGATIONS) after the reference.
    return bytes.toString('utf8') + brief.slice(match[0].length);
  } finally { closeSync(fd); }
}

// Only read metadata immediately after the host's attempt header. Older hosts sent just that header.
export function parseBrief(value) {
  text(value, 'brief');
  if (!value.startsWith(HEADER)) return { link: null, brief: value };
  const frame = FRAME.exec(value);
  demand(frame, 'invalid workflow attempt header');
  let brief = value.slice(frame[0].length);
  const metadata = {};
  if (brief.startsWith(PLUGINS)) {
    const end = brief.indexOf('\n');
    demand(end >= 0, 'workflow plugin metadata requires a line ending');
    const line = brief.slice(0, end).replace(/\r$/, '');
    let plugins;
    try { plugins = JSON.parse(line.slice(PLUGINS.length)); }
    catch { throw new TypeError('workflow plugin metadata requires a JSON list'); }
    metadata.agentPluginsOff = checkedPluginsOff(plugins);
    demand(line === `${PLUGINS} ${JSON.stringify(plugins)}`, 'workflow plugin metadata requires compact JSON');
    brief = brief.slice(end + 1);
  }
  demand(brief.trim(), 'workflow brief must have content');
  const link = checkedLink({ workflowRunId: frame[1], stepIndex: Number(frame[2]), attempt: Number(frame[3]) });
  return { link, brief, ...metadata };
}

export function checkedOrigin(value) {
  demand(isObject(value), 'turn origin must be an object');
  const { workflowRunId, stepIndex, attempt, provider, model, effort } = value;
  if (workflowRunId === null) {
    demand(stepIndex === null, 'turn origin without workflow requires null stepIndex');
    demand(attempt === null, 'turn origin without workflow requires null attempt');
  } else checkedLink({ workflowRunId, stepIndex, attempt });
  demand(PROVIDERS.includes(provider), 'turn origin provider is invalid');
  demand(typeof model === 'string' && MODEL.test(model), 'turn origin model is invalid');
  demand(effort === null || adapterOf(provider).efforts.includes(effort), 'turn origin effort is invalid');
  demand(Object.keys(value).length === 6, 'turn origin has unexpected fields');
  return value;
}

export function turnOrigin(link, { provider, model, effort }) {
  return checkedOrigin({ ...(link === null ? standalone : checkedLink(link)), provider, model, effort });
}
