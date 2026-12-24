/** A screen for tests: what a terminal shows after the few sequences the program writes. */
export function render(output) {
  let rows = [''];
  let row = 0;
  let column = 0;
  const tokens = output.match(/\x1b\][^\x1b\x07]*(?:\x07|\x1b\\)|\x1b\[\??[0-9;]*[A-Za-z]|\r|\n|[^\x1b\r\n]+/g) ?? [];
  for (const token of tokens) {
    if (token === '\r') column = 0;
    else if (token === '\n') { row += 1; if (rows[row] === undefined) rows[row] = ''; column = 0; }
    else if (token === '\x1b[2K') rows[row] = '';
    else if (token === '\x1b[1A') row = Math.max(0, row - 1);
    else if (token === '\x1b[J') { rows.length = row + 1; rows[row] = rows[row].slice(0, column); }
    else if (token === '\x1b[2J' || token === '\x1b[3J') rows = [''], row = 0, column = 0;
    else if (!token.startsWith('\x1b')) {
      rows[row] = rows[row].slice(0, column).padEnd(column) + token + rows[row].slice(column + token.length);
      column += token.length;
    }
  }
  return rows;
}
