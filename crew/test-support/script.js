/**
 * A scripted driver that stands where the crew will: each piece of work it is given takes the next
 * turn of its script. No agent is started. It is for tests only.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const POLL_MS = 100;

function refuseUnknown(value, fields, what) {
  const extra = Object.keys(value).find(name => !fields.includes(name));
  if (extra) throw new Error(`stand-in script: unknown field ${extra} in ${what}`);
}

const inside = file => typeof file === 'string' && file !== '' && !path.isAbsolute(file)
  && !path.normalize(file).startsWith('..');

export function checkScript(script) {
  if (!script || typeof script !== 'object') throw new Error('stand-in script: the script must be an object');
  refuseUnknown(script, ['log', 'turns'], 'the script');
  if (typeof script.log !== 'string' || !path.isAbsolute(script.log)) throw new Error('stand-in script: log must be an absolute path');
  if (!Array.isArray(script.turns) || script.turns.length === 0) throw new Error('stand-in script: turns must be a list with a turn in it');
  for (const turn of script.turns) {
    refuseUnknown(turn, ['workMs', 'report', 'ask', 'until', 'write'], 'a turn');
    if (!Number.isSafeInteger(turn.workMs) || turn.workMs < 0) throw new Error('stand-in script: workMs must be a nonnegative integer');
    if ((turn.report === undefined) === (turn.ask === undefined)) throw new Error('stand-in script: a turn has report or ask, one of them');
    if (turn.report !== undefined && !['complete', 'continue'].includes(turn.report)) throw new Error('stand-in script: report must be complete or continue');
    if (turn.ask !== undefined && (!Array.isArray(turn.ask) || turn.ask.length === 0)) throw new Error('stand-in script: ask must be a list with a question in it');
    if (turn.until !== undefined && (typeof turn.until !== 'string' || !path.isAbsolute(turn.until))) throw new Error('stand-in script: until must be an absolute path');
    if (turn.write !== undefined && (!Array.isArray(turn.write)
      || !turn.write.every(file => inside(file?.path) && typeof file.content === 'string'))) {
      throw new Error('stand-in script: write must be a list of { path inside the folder, content }');
    }
  }
  return script;
}

export function createStandInDriver(script, session, cwd) {
  const turns = [...script.turns];
  let timer = null;
  const log = entry => appendFileSync(script.log, `${JSON.stringify(entry)}\n`);

  function finish(turn) {
    if (turn.until !== undefined && !existsSync(turn.until)) {
      timer = setTimeout(() => finish(turn), POLL_MS);
      return;
    }
    timer = null;
    for (const file of turn.write ?? []) {
      const target = path.join(cwd, file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    if (turn.ask) session.ask(turn.ask);
    else {
      log({ type: 'reported', status: turn.report });
      session.report(turn.report);
    }
  }

  function work(entry) {
    log(entry);
    if (timer !== null) return; // Queued for the turn that is on.
    const turn = turns.shift();
    if (!turn) throw new Error('stand-in script: no turn left for this work');
    timer = setTimeout(() => finish(turn), turn.workMs);
  }

  const drop = () => {
    clearTimeout(timer);
    timer = null;
  };

  return {
    brief: ({ brief, identifier, round }) => work({ type: 'brief', identifier, round, text: brief }),
    correction: ({ text, identifier }) => work({ type: 'correction', identifier, text }),
    answer: ({ text, identifier }) => work({ type: 'answer', identifier, text }),
    pause: drop,
    stop: drop,
  };
}
