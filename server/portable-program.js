import { createHash } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';

const MAX_ENCODED = 1024 * 1024;
const MAX_SOURCE = 8 * 1024 * 1024;

// A one-shot command receives the program on stdin. An interactive terminal needs stdin
// for the user's brief, so it reads a named tmux buffer instead. Both verify the exact
// bytes produced locally before importing the module. A detached child can reuse stdin.
function loader(digest) {
  return [
    'const a=process.argv;',
    'const payload=a[1]?.startsWith("cd-")',
    '?require("node:child_process").execFileSync("tmux",["save-buffer","-b",a.splice(1,1)[0],"-"],{timeout:10000,maxBuffer:' + MAX_ENCODED + '})',
    ':require("node:fs").readFileSync(0);',
    'if(require("node:crypto").createHash("sha256").update(payload).digest("hex")!=="' + digest + '")throw Error("Unexpected program digest");',
    'try{const db=new (require("node:sqlite").DatabaseSync)(":memory:");',
    'if(typeof db.isTransaction!=="boolean")process.exit(78);db.close()}catch{process.exit(78)}',
    'globalThis.__encoded=payload.toString("ascii");',
    'globalThis.__launch=[...process.execArgv,"--"];',
    'a.splice(1,0,"workflow.mjs");',
    'const src=require("node:zlib").brotliDecompressSync(Buffer.from(globalThis.__encoded,"base64"),{maxOutputLength:' + MAX_SOURCE + '});',
    'import("data:text/javascript;base64,"+src.toString("base64")).catch(()=>{console.error("Could not load workflow program");process.exitCode=1})',
  ].join('');
}

// The trusted local CLI emits one canonical base64 line. Never forward a diagnostic,
// a partial stream, or a payload that exceeds the limits of either transport.
export function portableProgram(stdout) {
  if (typeof stdout !== 'string') throw new TypeError('Expected program text');
  const encoded = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (encoded.length === 0 || encoded.length > MAX_ENCODED) throw new RangeError('Unexpected program size');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw new Error('Invalid program encoding');
  const source = brotliDecompressSync(bytes, { maxOutputLength: MAX_SOURCE });
  if (!source.length) throw new Error('Empty program');
  const input = Buffer.from(encoded);
  const digest = createHash('sha256').update(input).digest('hex');
  return { input, args: ['--input-type=commonjs', '-e', loader(digest), '--'] };
}
