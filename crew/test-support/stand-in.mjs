#!/usr/bin/env node
/** The crew's real terminal program over a scripted driver: `node stand-in.mjs <script.json>`. */
import { readFileSync } from 'node:fs';
import { runTerminal } from '../src/terminal/program.js';
import { checkScript, createStandInDriver } from './script.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

try {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length) throw new Error('usage: stand-in.mjs <script.json>');
  const script = checkScript(JSON.parse(readFileSync(file, 'utf8')));
  const terminal = runTerminal({
    input: process.stdin,
    output: process.stdout,
    version,
    createDriver: session => createStandInDriver(script, session, process.cwd()),
  });
  for (const signal of ['SIGHUP', 'SIGTERM']) process.once(signal, terminal.hangUp);
  await terminal;
} catch (error) {
  process.stderr.write(`stand-in: ${error?.message || error}\n`);
  process.exitCode = 1;
}
