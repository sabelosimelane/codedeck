/** `run --brief`: one round of a crew for a person at a terminal (Spec §10.1). */
import { openCrew } from './crew.js';
import { demand, text } from './guard.js';
import { clean } from './terminal/screen.js';

export const EXIT = { complete: 0, failed: 1, remaining: 3, owner: 4 };

const questionLines = questions => questions.flatMap((item, index) => [
  `${index + 1}. ${item.question}`,
  ...(item.options ?? []).map((option, at) => `   ${'abcdef'[at]}) ${option}`),
  ...(item.recommended === null ? [] : [`   Recommended: ${item.recommended}`]),
]);

export async function runBrief({ brief, print, signal, ...given }) {
  text(brief, 'runBrief: brief');
  demand(typeof print === 'function', 'runBrief: print must be a function');
  // Members choose much of this text, and it reaches the owner's terminal (§10.3).
  const shown = message => print(String(message).split('\n').map(line => clean(line.replaceAll('\t', '  '))).join('\n'));
  const crew = await openCrew({ ...given, print: shown });
  try {
    crew.post({ type: 'brief', brief });
    const outcome = await crew.advance(signal);
    if (outcome.status !== 'needs_input') return { code: outcome.status === 'complete' ? EXIT.complete : EXIT.remaining };
    shown(['The owner is needed.', ...questionLines(outcome.questions)].join('\n'));
    return { code: EXIT.owner };
  } finally {
    try {
      // Its run stays for a next `run --brief`: only a closed or left terminal cleans it up (§10.5).
      await crew.leave({ keepRun: true });
    } finally {
      await crew.close();
    }
  }
}
