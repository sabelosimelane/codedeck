// One invocation on the selected SSH host. Only the installed CodeDeck code is
// bundled. The request and response are data on stdin/stdout, never shell text.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { buildCandidateManifest } from './candidate-manifest.js';
import { openVerifyWorkspace, readWorkspaceChanges, promoteWorkspaceChanges } from './verify-workspace.js';

async function execute({ operation, args }) {
  switch (operation) {
    case 'manifest': return buildCandidateManifest(args);
    case 'open': return openVerifyWorkspace({ ...args, execFile });
    case 'read': {
      const edits = await readWorkspaceChanges({ ...args, execFile });
      return edits.map(({ before, after, ...edit }) => ({
        ...edit, before: before === null ? null : before.toString('base64'),
        after: after === null ? null : after.toString('base64'),
      }));
    }
    case 'promote': {
      const changes = args.changes.map(({ before, after, ...edit }) => ({
        ...edit, before: before === null ? null : Buffer.from(before, 'base64'), after: Buffer.from(after, 'base64'),
      }));
      await promoteWorkspaceChanges({ places: args.places, changes });
      return true;
    }
    default: throw new Error('Unknown remote Verify operation');
  }
}

try {
  const result = await execute(JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  // A failed git command can carry arbitrary stderr. Only workspace guard
  // failures are safe to report directly to the coordinator.
  const reason = /^Verify workspace [^\r\n]{1,450}$/.test(error.message) ? error.message : 'Host operation failed';
  process.stdout.write(JSON.stringify({ error: reason }));
}
