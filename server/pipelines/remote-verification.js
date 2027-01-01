import { build } from 'esbuild';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const loader = 'const b=require("node:zlib").inflateRawSync(Buffer.from(process.argv[1],"base64"),{maxOutputLength:1048576});'
  + 'import("data:text/javascript;base64,"+b.toString("base64")).catch(()=>{process.exitCode=1})';
let program;
async function hostProgram() {
  if (program) return program;
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./verify-host.js', import.meta.url))],
    platform: 'node', target: 'node22', format: 'esm', bundle: true, write: false, minify: true, metafile: true,
    // run-worktree also imports terminal transport helpers. No PTY is used by Verify.
    plugins: [{ name: 'no-terminal', setup(builder) {
      builder.onResolve({filter:/^node-pty$/}, () => ({ path:'node-pty', external:true, sideEffects:false }));
    } }],
  });
  if (Object.values(result.metafile.outputs).some(output => output.imports.some(dep => !isBuiltin(dep.path))))
    throw new Error('Remote Verify must use only Node built-ins on the host');
  program = deflateRawSync(result.outputFiles[0].contents).toString('base64');
  return program;
}

const absolute = z.string().refine(s => isAbsolute(s) && resolve(s) === s && !s.includes('\0'));
const repository = z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/);
const place = z.strictObject({repository, worktreePath:absolute, path:absolute});
const workspace = z.strictObject({ root:absolute, places:z.array(place).min(1) });
const file = z.string().min(1).refine(p => !p.includes('\0')
  && p.split('/').every(s => !['','.','..','.git'].includes(s.toLowerCase())));
const bytes = z.base64().nullable();
const hash = z.string().regex(/^[a-f0-9]{64}$/).nullable();
const type = z.enum(['file','link']).nullable();
const mode = z.int().min(0).max(0o7777).nullable();
const changes = z.array(z.strictObject({
  repository, path:file, kind:z.enum(['added','deleted','modified','retyped']),
  before:bytes, after:bytes, beforeDigest:hash, afterDigest:hash, beforeMode:mode, afterMode:mode, beforeType:type, afterType:type,
}));
function checked(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error('Invalid remote Verify response at ' + result.error.issues[0].path.join('.'));
  return result.data;
}

function decodeChanges(result, places) {
  return checked(changes, result).map(edit => {
    if (!places.some(p => p.repository === edit.repository)) throw new Error('Unexpected remote Verify repository');
    const value = { ...edit };
    for (const side of ['before','after']) {
      const buffer = edit[side] === null ? null : Buffer.from(edit[side], 'base64');
      const missing = side === 'before' ? edit.kind === 'added' : edit.kind === 'deleted';
      const digest = buffer === null ? null : createHash('sha256').update(buffer).digest('hex');
      if ((buffer === null) !== missing || (edit[side+'Mode'] === null) !== missing
        || (edit[side+'Type'] === null) !== missing || digest !== edit[side+'Digest'])
        throw new Error('Invalid remote Verify ' + side + ' identity for ' + edit.path);
      value[side] = buffer;
    }
    return value;
  });
}

export function createRemoteVerification(runner) {
  if (runner?.kind !== 'ssh' || typeof runner.run !== 'function') throw new TypeError('Remote Verify requires an SSH runner');
  async function invoke(operation, args) {
    const input = Buffer.from(JSON.stringify({operation, args}));
    const {stdout} = await runner.run('node', ['--input-type=commonjs','-e',loader,'--',await hostProgram()],
      {input, timeout:180000, maxBuffer:16 * 1024 * 1024});
    let value;
    try { value = JSON.parse(stdout); }
    catch { throw new Error('Malformed remote Verify ' + operation + ' response'); }
    if (typeof value?.error === 'string') throw new Error('Remote Verify ' + operation + ': ' + value.error);
    return value;
  }
  return {
    remoteManifest: args => invoke('manifest', args),
    verifyWorkspace: {
      async openVerifyWorkspace({worktreePath, notesDir, stepIndex, attempt, repositories}) {
        const roots = repositories.map(({repository,worktreePath}) => ({repository,worktreePath}));
        const result = checked(workspace, await invoke('open', {worktreePath, notesDir, stepIndex, attempt, repositories:roots}));
        if (result.root !== join(worktreePath, notesDir, 'workspace-' + stepIndex + '-' + attempt)
          || roots.length !== result.places.length || roots.some(({repository,worktreePath}, i) => {
            const current = result.places[i];
            return current.repository !== repository || current.worktreePath !== worktreePath
              || current.path !== join(result.root, encodeURIComponent(repository));
          })) throw new Error('Misdirected remote Verify workspace');
        return result;
      },
      async readWorkspaceChanges({places}) {
        return decodeChanges(await invoke('read', {places}), places);
      },
      async promoteWorkspaceChanges({places, changes}) {
        const encoded = changes.map(({before, after, ...edit}) => ({
          ...edit, before:before === null ? null : before.toString('base64'), after:after.toString('base64'),
        }));
        checked(z.literal(true), await invoke('promote', {places, changes:encoded}));
      },
    },
  };
}
