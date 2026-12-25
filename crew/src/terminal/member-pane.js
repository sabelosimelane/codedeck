/** Runs inside the worker's own tmux PTY. Only sanitized activity reaches the terminal. */
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { absolute, demand } from '../guard.js';
import { launchPacket, requirePane } from './pane-wire.js';
import { activityLine } from './activity.js';
import { clean } from './screen.js';

const socket = createConnection({ path: absolute(process.argv[2], 'member socket'), allowHalfOpen: true });
const send = (kind, value) => socket.write(JSON.stringify([kind, value]) + '\n');
const stop = () => {
  // This group was created by tmux solely for this turn.
  process.kill(-process.pid, 'SIGKILL');
};
socket.on('error', stop);
socket.setEncoding('utf8');
let input = '';
socket.on('data', part => { input += part; });
socket.on('end', () => {
  let packet;
  try { packet = JSON.parse(input); } catch { throw new Error('Invalid member launch data'); }
  input = '';
  const { member, model, command, role, env, args, prompt } = launchPacket(packet);
  demand(process.stdout.isTTY, 'A worker must have its own terminal');
  const pane = requirePane(process.env.TMUX_PANE);
  const label = clean(`${member} · ${role} · ${command} ${model}`);
  const started = Date.now();
  const display = action => {
    const elapsed = Math.floor((Date.now() - started) / 1000);
    process.stdout.write(`\x1b[36m${label}\x1b[0m  ${elapsed}s  ${action}\n`);
  };
  // Keep the provider in this terminal's foreground process group. The JSON protocol still uses pipes.
  const child = spawn(command, args, { env: { ...env, TMUX: process.env.TMUX, TMUX_PANE: pane }, stdio: 'pipe' });
  display('Starting');
  const pulse = setInterval(() => display('Working'), 30000);
  child.stdout.on('data', data => send('out', data.toString('base64')));
  child.stderr.on('data', data => send('err', data.toString('base64')));
  createInterface({ input: child.stdout }).on('line', line => {
    const action = activityLine(line);
    if (action) display(action);
  });
  child.on('error', () => { display('Launch failed'); socket.destroy(); stop(); });
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(); });
  child.stdin.end(prompt);
  child.on('exit', code => {
    clearInterval(pulse);
    // Drain provider output before reporting exit, even when descendants kept descriptors open.
    const limit = setTimeout(stop, 2000);
    child.once('close', () => {
      clearTimeout(limit);
      send('exit', code);
      socket.end();
    });
  });
});
