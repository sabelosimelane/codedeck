import { adapterOf, PROVIDERS } from '../adapters/index.js';
import { demand, integer, isObject, text } from '../guard.js';

export function requirePane(id) {
  demand(typeof id === 'string' && /^%\d+$/.test(id), 'Automatic development needs a tmux pane');
  return id;
}

export function parentSession(name) {
  demand(typeof name === 'string' && /^[a-zA-Z0-9_-]{1,230}$/.test(name), 'Invalid tmux parent session');
  return name;
}

export function panePid(raw) {
  demand(/^[1-9]\d*$/.test(raw), 'tmux returned an invalid pane pid');
  return integer(Number(raw), 'pane pid', 2, 2 ** 31 - 1);
}

export function launchPacket(packet) {
  demand(isObject(packet) && PROVIDERS.some(id => adapterOf(id).command === packet.command), 'Invalid worker command');
  demand(Array.isArray(packet.args) && packet.args.every(arg => typeof arg === 'string' && !arg.includes('\0')), 'Invalid worker args');
  demand(isObject(packet.env) && typeof packet.env.PATH === 'string' && packet.env.PATH.length > 0, 'Invalid worker env PATH');
  for (const [key, value] of Object.entries(packet.env)) {
    demand(key && !/[=\0]/.test(key) && typeof value === 'string' && !value.includes('\0'), 'Invalid worker env entry');
  }
  text(packet.prompt, 'worker prompt');
  demand(/^m[1-9]\d*$/.test(text(packet.member, 'worker member')), 'Invalid worker member');
  demand(packet.role === 'builder', 'Invalid worker role');
  demand(!/[\x00-\x1f\x7f-\x9f]/.test(text(packet.model, 'worker model')), 'Invalid worker model');
  return packet;
}

export function readFrame(line) {
  let pair;
  try { pair = JSON.parse(line); } catch { throw new Error('Invalid terminal frame encoding'); }
  demand(Array.isArray(pair) && pair.length === 2, 'Invalid terminal frame');
  const [type, value] = pair;
  if (type === 'exit') {
    demand(value === null || (Number.isInteger(value) && value >= 0 && value <= 255), 'Invalid terminal exit frame');
    return pair;
  }
  demand(['out','err'].includes(type) && typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value,
    'Invalid terminal output frame');
  return [type, Buffer.from(value, 'base64')];
}
