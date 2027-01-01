// One delivery protocol for single terminals and task workers. The caller owns
// reservation, cancellation, terminal observations and the durable outcome.
import { DRIVER_LIMITS, DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { cellsKeptInSight, draftProgress, scrollsDraft } from './input-readers.js';
import { sameScreen } from './stop-detector.js';
import {
  askAboutDraft, askAboutInput, confirmSent, doubtAboutPiece, doubtAboutTyped, echoCounts,
  grokKeptDraft, nextPiece, sessionEnded, whatDiffered, whatWasRead,
} from './turn.js';

// xterm sends reports over the same channel as keys. Ignore only complete no-button
// motion, focus and colour replies. Clicks, drags, wheel, mixed or partial input still stop delivery.
export const TERMINAL_REPORTS = /^(?:\x1b\[<35;[1-9]\d*;[1-9]\d*M|\x1b\[[IO]|\x1b\]1[012];rgb:[\da-fA-F]{4}\/[\da-fA-F]{4}\/[\da-fA-F]{4}(?:\x07|\x1b\\))+$/;

export function canTypePrompt(observation, prompt) {
  // Check the whole line before reserving a prompt or leaving a partial draft.
  const cells = scrollsDraft(observation.agentCli) ? cellsKeptInSight(observation) : DRIVER_LIMITS.typedPiece;
  for (let from = 0; from < prompt.length;) {
    const piece = nextPiece(prompt, from, cells);
    if (piece === null) return false;
    from += piece.length;
  }
  return true;
}

/**
 * Nothing more is typed, and the log says which check failed and, where two readings were compared, what
 * `differed` between them. The next `ends` puts it to the owner.
 */
export function doubt(watch, events, by, differed = null) {
  watch.failure = askAboutDraft(by);
  events.doubted(watch.driver, watch.driver.lastSeq, by, differed);
}

/** Only a sent verdict proves acceptance. An absent result means cancellation or
 * that the caller's ends() has already dealt with the failed check. */
export async function submitPrompt(watch, prompt, before, { clock, panes, pause, events, isClosing, look, ends }) {
  /** Hands one write to tmux, unless the driver was stopped or its terminal is being closed. True when it succeeded. */
  async function write(watch, operation, dispatch) {
    if (watch.revoked || isClosing(watch.driver.sessionId)) return false;
    if (watch.ownerTyped) {
      doubt(watch, events, 'owner');
      return false;
    }
    // Set in the same step as the check: a stop that comes later waits for this write to settle.
    watch.writing = (async () => {
      try {
        await dispatch();
        return true;
      } catch (error) {
        events.fault(watch.driver, operation, error);
        return false;
      }
    })();
    const written = await watch.writing;
    watch.writing = null;
    return written;
  }

  /** The input is in doubt: nothing more is typed. The terminal is read once, because its loss comes first. */
  async function giveUp(watch) {
    watch.failure ??= askAboutInput();
    const seen = await look(watch);
    if (!watch.revoked) ends(watch, seen);
  }

  /** The reading that shows the line typed so far, or null when the driver is not sending any more. */
  async function readBack(watch, { line, shown, before, latest }) {
    const started = clock.now();
    for (let reading = 1; ; reading += 1) {
      await pause(watch, DRIVER_TIMING.echoMs);
      if (watch.revoked) return null;
      const seen = await look(watch);
      if (watch.revoked) return null;
      const { observation } = seen;
      const unlike = watch.ownerTyped ? 'owner' : observation === undefined ? 'reading'
        : doubtAboutPiece({ before, latest, after: observation, context: seen.context, line, shown });
      if (observation && (unlike !== null || reading > 1)) events.echo(watch.driver, {
        reading, elapsedMs: Math.floor(clock.now() - started), piece: 1, ...echoCounts(before, observation, line, shown),
      });
      if (unlike !== null && (unlike !== 'prefix' || reading === DRIVER_LIMITS.echoReadings)) {
        doubt(watch, events, unlike === 'prefix' ? 'input' : unlike, observation ? whatWasRead({ observation, line }) : null);
      }
      if (ends(watch, seen)) return null;
      if (unlike === null) return observation;
    }
  }

  /**
   * Types the line and returns its last echo and how much was read back, or null when the driver is not
   * sending any more. An input that scrolls shows only the end of a long draft, so there every piece is
   * read back while it is in sight.
   */
  async function type(watch, { paneId, prompt, before }) {
    const scrolls = scrollsDraft(before.agentCli);
    let typed = 0;
    let latest = before;
    while (typed < prompt.length) {
      if (typed > 0 && !scrolls) await pause(watch, DRIVER_TIMING.pieceMs);
      if (watch.revoked) return null;
      const piece = nextPiece(prompt, typed, scrolls ? cellsKeptInSight(latest) : DRIVER_LIMITS.typedPiece);
      // The pane can shrink after the initial check.
      if (piece === null) { await giveUp(watch); return null; }
      const written = await write(watch, 'literal', () => panes.typeLiteral(paneId, piece));
      if (watch.revoked) return null;
      if (!written) { await giveUp(watch); return null; }
      const shown = typed;
      typed += piece.length;
      // The final Grok piece is checked by the normal pre-Enter read below.
      // Its hidden prefix must end within the offset proved on the previous read.
      if (before.agentCli === 'grok' && typed === prompt.length) return { shown, echo: null };
      if (scrolls) latest = await readBack(watch, { line: prompt.slice(0, typed), shown, before, latest });
      if (latest === null) return null;
    }
    return scrolls ? { shown: prompt.length, echo: latest } : { shown: 0, echo: null };
  }

  /** OpenCode mini can finish in under a second. Take one early sample,
   * then keep the regular cadence and deadline. An idle screen proves nothing. */
  async function confirm(verified) {
    const { acceptPollMs, acceptMs } = DRIVER_TIMING;
    const enteredAt = clock.now();
    let otherProgram = false;
    let early = watch.driver.agentCli === 'opencode';
    let reading = 0;
    let retained = verified.agentCli === 'grok';
    for (;;) {
      const elapsed = clock.now() - enteredAt;
      const next = early && elapsed < DRIVER_TIMING.echoMs ? DRIVER_TIMING.echoMs
        : Math.min((Math.floor(elapsed / acceptPollMs) + 1) * acceptPollMs, acceptMs);
      early = false;
      await pause(watch, elapsed >= acceptMs ? acceptPollMs : next - elapsed);
      if (watch.revoked) return;
      const seen = await look(watch);
      if (watch.revoked) return;
      // Its closing decides first; when that fails, the agent may still be seen to have started.
      if (seen.context.closing) { retained = false; continue; }
      if (ends(watch, seen)) return;
      const result = confirmSent({ observation: seen.observation, elapsedMs: seen.at - enteredAt, line: prompt, otherProgram, context: seen.context });
      ({ otherProgram } = result);
      if (result.verdict === 'gone') return sessionEnded();
      reading++;
      retained &&= !watch.ownerTyped && grokKeptDraft(verified, seen.observation, seen.context);
      if (result.verdict === 'late') {
        const retainedNewline = retained && reading > 1;
        events.echo(watch.driver, {
          afterEnter: 1, reading, elapsedMs: Math.floor(seen.at - enteredAt), piece: 0,
          ownerTyped: Number(watch.ownerTyped), retainedNewline: Number(retainedNewline),
          // A new draft can show a shorter prefix. Only scrolled input needs the prior verified offset.
          ...echoCounts(verified, seen.observation, prompt, seen.observation.input.kind === 'scrolled' ? prompt.length : 0),
        });
        return retainedNewline ? confirmSent.grokDraft : confirmSent.late;
      }
      if (result.verdict === 'sent') return result;
    }
  }

  const { paneId } = watch.driver;
  const typed = await type(watch, { paneId, prompt, before: before.observation });
  if (typed === null) return;
  const needsSettle = ['codex', 'muse'].includes(watch.driver.agentCli);
  let previous = null;
  let visible = 0;
  const started = clock.now();
  let settling = false;
  let verified;
  for (let reading = 1; ; reading += 1) {
    await pause(watch, DRIVER_TIMING.echoMs);
    if (watch.revoked) return;
    const after = await look(watch);
    if (watch.revoked) return;
    if (watch.ownerTyped) doubt(watch, events, 'owner');
    else if (watch.stale) watch.failure = askAboutInput();
    else if (after.observation === undefined) doubt(watch, events, 'reading');
    else {
      const unlike = doubtAboutTyped({ before: before.observation, after: after.observation, previous, line: prompt, ...typed, context: after.context });
      if (after.observation && (unlike !== null || previous !== null)) events.echo(watch.driver, {
        reading, elapsedMs: Math.floor(clock.now() - started), piece: 0, ...echoCounts(before.observation, after.observation, prompt, typed.shown),
      });
      // A prefix must pass all the same surrounding checks as a complete
      // draft. Once the whole line has been proved, it must stay complete.
      const unchanged = unlike === 'input' && after.observation.input.kind === 'empty'
        && before.observation.screenColumns === after.observation.screenColumns
        && before.observation.screenRows === after.observation.screenRows
        && sameScreen(before.observation, after.observation);
      if (!settling && !typed.echo && !after.failed && reading < DRIVER_LIMITS.echoReadings
          && (unlike === 'prefix' || unchanged)) {
        // A shorter draft or a return to the placeholder can be an edit.
        const { input } = after.observation;
        const progress = draftProgress(input, prompt, typed.shown);
        const next = progress.prefix ? progress.matched + (input.cursorDelta ?? 0) : 0;
        if (next >= visible) {
          visible = next;
          previous = after.observation;
          continue;
        }
      }
      // A terminal that ended leaves no second reading to count.
      if (unlike !== null) {
        const by = unlike === 'prefix' ? 'input' : unlike;
        doubt(watch, events, by, after.observation === null ? null : whatDiffered({ before: before.observation, after: after.observation }));
      }
    }
    if (ends(watch, after)) return;
    // Codex and Muse may treat Enter as a newline just after drawing a paste. Verify it again one interval later.
    if (!needsSettle || settling) { verified = after.observation; break; }
    settling = true;
  }

  const entered = await write(watch, 'enter', () => panes.pressEnter(paneId));
  if (watch.revoked) return;
  if (!entered) { await giveUp(watch); return; }
  return confirm(verified);
}
