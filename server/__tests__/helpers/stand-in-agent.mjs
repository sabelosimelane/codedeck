// A stand-in for an agent CLI: it draws Codex's input box, echoes what is typed and "works" after Enter.
const width = process.stdout.columns;
const height = process.stdout.rows;
const rule = '─'.repeat(width);
const transcript = [];
let draft = '';
function draw() {
  const rows = [''];
  for (const word of draft.split(' ')) {
    const joined = rows.at(-1) === '' ? word : `${rows.at(-1)} ${word}`;
    if (joined.length <= width - 6) rows[rows.length - 1] = joined; else rows.push(word);
  }
  const input = draft === '' ? ['\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m'] : rows.map((row, index) => (index === 0 ? '› ' : '  ') + row);
  const below = [rule, '  demo default · ~/work/demo', ...(draft === '' ? ['  ← for agents · ? for shortcuts'] : [])];
  const all = [...transcript, '', rule, ...input, ...below];
  const top = height - all.length;
  process.stdout.write(`\x1b[2J\x1b[H${'\r\n'.repeat(top)}${all.join('\r\n')}`);
  process.stdout.write(`\x1b[${height - below.length};${draft === '' ? 3 : rows.at(-1).length + 3}H`);
}
process.stdin.setRawMode(true);
process.stdin.on('data', data => {
  for (const char of data.toString('utf8')) {
    if (char === '\r') { transcript.push(`› ${draft}`, '• Working (1s • esc to interrupt)'); draft = ''; } else draft += char;
  }
  draw();
});
process.stdout.write('shell history before the agent\r\n\x1b[?1049h');
draw();
