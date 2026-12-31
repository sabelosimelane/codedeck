// A raw PTY program for the driver test. Hold an intermediate frame until the
// engine has actually read it, regardless of host scheduling or tmux startup.
import { watchFile } from 'node:fs';
import { agentScreen } from './driver-screens.js';

const [gate, mode, agentCli] = process.argv.slice(2);
const { columns, rows } = process.stdout;
let line = '';
let submissions = 0;
let complete = false;

function paint() {
  const partial = mode === 'divergent' ? 'Respect ' : line.slice(0, line.indexOf(' ') + 1);
  const shown = complete ? line + (mode === 'extra' ? ' ' : '') : partial;
  const transcript = submissions ? ['Received ' + submissions + ' submission(s), ' + line.length + ' characters'] : ['Ready'];
  if (submissions && agentCli === 'kiro') transcript.push('ᗣ Thinking... (esc to cancel)');
  if (submissions && agentCli === 'agy') transcript.push('⣻  Generating... 1s');
  const input = shown.length > 180 ? [shown.slice(0, 180), shown.slice(181)] : [shown];
  const screen = agentScreen(agentCli, {
    width: columns, height: rows, transcript, working: Boolean(submissions && agentCli === 'muse'),
    draft: line && !submissions ? input : null,
  });
  if (submissions && agentCli === 'agy') screen.rows[rows - 1] = 'esc to cancel      Example · medium';
  if (submissions && agentCli === 'cursor') screen.rows[screen.cursorRow] += '       ctrl+c to stop';
  if (submissions && agentCli === 'aider') screen.rows[screen.cursorRow] = 'Working on the answer';
  process.stdout.write('\x1b[2J\x1b[H' + screen.rows.join('\r\n') + '\x1b[' + (screen.cursorRow + 1) + ';' + (screen.cursorColumn + 1) + 'H');
}

process.stdin.setRawMode(true);
process.stdin.on('data', data => {
  for (const char of data.toString('utf8')) {
    if (char === '\r') submissions += 1;
    else line += char;
  }
  paint();
});
watchFile(gate, { interval: 10, persistent: false }, stats => {
  if (stats.size > 0) { complete = true; paint(); }
});
process.stdout.write('\x1b[?1049h');
paint();
