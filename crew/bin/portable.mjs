/** Build at the CodeDeck checkout. Every file here belongs to Crew, never to the project being built. */
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const source = name => readFileSync(file(name), 'utf8');

async function bundle(entry, format, options = {}) {
  const result = await build({
    entryPoints: [file(entry)], absWorkingDir: file('../'), format,
    platform: 'node', target: 'node22', bundle: true, minify: true, write: false,
    ...options,
  });
  return result.outputFiles[0].text;
}

export async function portableProgram() {
  // The member pane is launched by tmux as a separate Node process. It cannot resolve imports
  // from the coordinator. The other two scripts already run standalone.
  const pane = await bundle('../src/terminal/member-pane.js', 'cjs');
  const program = await bundle('./codedeck-crew.mjs', 'esm', {
    alias: { 'better-sqlite3': file('../src/portable-database.js') },
    define: {
      'import.meta.portable': 'true',
      'import.meta.crewVersion': JSON.stringify(JSON.parse(source('../package.json')).version),
      'import.meta.crewClient': JSON.stringify(source('./crew.cjs')),
      'import.meta.crewProof': JSON.stringify(source('../../repair-proof/index.mjs')),
      'import.meta.crewPane': JSON.stringify(pane),
      'import.meta.crewClone': JSON.stringify(source('../src/clone-npm.py')),
    },
  });
  return brotliCompressSync(program, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }).toString('base64');
}
