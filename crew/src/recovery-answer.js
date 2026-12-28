/** Carries the owner's answer about a blocked repair to the crew that is running (Spec §7.3). */
import { demand, isObject, absolute } from './guard.js';
import { ask, readOwnerFile } from './report.js';
import { readCommand } from './service/protocol.js';
import { socketPathFor } from './service/server.js';

const STATES = ['applied', 'replayed', 'offline', 'conflict'];
const offline = reason => ({ state: 'offline', reason });

function checkedResult(value) {
  demand(isObject(value) && Object.keys(value).length === 2, 'the reply: result must have a state and a reason');
  demand(STATES.includes(value.state), 'the reply: state is invalid');
  demand(value.reason === null || (typeof value.reason === 'string' && value.reason !== ''), 'the reply: reason must be text or null');
  return value;
}

/** With no crew running nothing is written: the host keeps the answer and sends it again. */
export async function recoveryAnswer(home, input) {
  absolute(home, 'recovery answer home');
  const { args } = readCommand('recovery.answer', input);
  const socketPath = socketPathFor(home, args.crewRunId);
  const served = readOwnerFile(socketPath);
  if (!served) return offline('no crew is running');
  let answer;
  try {
    answer = await ask(socketPath, { token: served.token, command: 'recovery.answer', args });
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return offline('the crew that left these files no longer runs');
    throw error;
  }
  demand(answer !== '', 'the reply: the crew closed without one');
  const reply = JSON.parse(answer);
  if (reply.code !== 0) throw new Error(`the crew refused the answer: ${reply.error}`);
  return checkedResult(reply.result);
}
