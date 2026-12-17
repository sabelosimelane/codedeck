// Installed beside this attempt's notes. Only the running controller validates evidence.
// A response is advisory. The controller always checks again on actual submission.
import { randomUUID } from 'node:crypto';
import { writeFile, rename, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const scope = '__STEP_ATTEMPT__';
const signal = process.argv[2];
if (process.argv.length !== 3 || !['CONTINUE', 'COMPLETE'].includes(signal))
  throw new Error('Usage: node validate-handoff.mjs CONTINUE|COMPLETE');
const nonce = randomUUID();
const file = name => new URL(name, import.meta.url);
const temporary = file('handoff-' + nonce + '.tmp');
await writeFile(temporary, scope + ' ' + nonce + ' ' + signal, { flag: 'wx', mode: 0o600 });
await rename(temporary, file('handoff-request.txt'));
const deadline = Date.now() + 90_000;
for (;;) {
  if (Date.now() >= deadline) throw new Error('No response from the active CodeDeck step. Check the run before submitting.');
  await wait(250);
  let reply;
  try {
    reply = await open(file('handoff-response.txt'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await reply.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576) throw new Error('Unsafe handoff response');
    const [id, status, ...lines] = (await reply.readFile('utf8')).split('\n');
    if (id !== nonce) continue;
    if (!['READY','REJECTED'].includes(status) || !lines.join('').trim()) throw new Error('Invalid handoff response');
    console.log(status, lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,''));
    process.exitCode = status === 'READY' ? 0 : 1;
    break;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await reply?.close();
  }
}
