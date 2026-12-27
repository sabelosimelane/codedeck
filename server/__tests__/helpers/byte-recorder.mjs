// A raw stdin recorder with an editable Codex-shaped prompt. No bytes are executed.
import { appendFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const [log, mode] = process.argv.slice(2);
if (!log || !['bare', 'bracketed'].includes(mode)) throw new Error('Expected a recorder path and paste mode');
const decoder = new StringDecoder('utf8');
let inPaste = false;
let escape = '';
let draft = [];
const record = event => appendFileSync(log, `${JSON.stringify(event)}\n`);

function draw() {
  const width = process.stdout.columns;
  const height = process.stdout.rows;
  const rule = '─'.repeat(width);
  const input = draft.length ? `› ${draft.join('')}` : '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m';
  const footer = [rule, '  demo default · ~/work/demo', ...(draft.length ? [] : ['  ← for agents · ? for shortcuts'])];
  const row = height - footer.length;
  process.stdout.write(`\x1b[2J\x1b[${row - 1};1H${[rule, input, ...footer].join('\r\n')}`);
  process.stdout.write(`\x1b[${row};${draft.length + 3}H`);
}

process.stdin.setRawMode(true);
process.stdin.on('data', bytes => {
  const submissions = [];
  for (const char of decoder.write(bytes)) {
    if (escape || char === '\x1b') {
      escape += char;
      if (escape === '\x1b[200~' || escape === '\x1b[201~') {
        inPaste = escape === '\x1b[200~';
        escape = '';
      } else if (!['\x1b[200~', '\x1b[201~'].some(marker => marker.startsWith(escape))) {
        throw new Error('Unexpected escape sequence in recorder input');
      }
    } else if (!inPaste && (char === '\r' || char === '\n')) {
      submissions.push(draft.join(''));
      draft = [];
    } else if (!inPaste && char === '\x7f') {
      draft.pop();
    } else {
      draft.push(char);
    }
  }
  record({ hex: bytes.toString('hex'), draft: draft.join(''), submissions });
  draw();
});

process.stdout.write('\x1b[?1049h');
if (mode === 'bracketed') process.stdout.write('\x1b[?2004h');
draw();
record({ mode, hex: '', draft: '', submissions: [] });
