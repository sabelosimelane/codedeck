import { StringDecoder } from 'node:string_decoder';

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const INTERRUPT = '\x03';
// A whole key sequence: CSI, SS3, or ESC and one character.
const KEY_SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[\s\S]|[^[O])/;
const PARTIAL_SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*|O)?$/;

/** How much of the end of `text` could be the start of the end-of-paste marker. */
function partialEnd(text) {
  for (let length = Math.min(PASTE_END.length - 1, text.length); length > 0; length -= 1) {
    if (PASTE_END.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

/**
 * Reads what a raw terminal with bracketed paste on receives (Spec §10.1). A submission is the text
 * pasted and typed up to an Enter outside a paste; Ctrl-C drops it and interrupts.
 */
export function createInputReader() {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let draft = '';
  let pasting = false;

  const paste = text => { draft += text.replace(/\r\n?/g, '\n'); };

  return {
    hasDraft: () => pasting || draft.length > 0 || pending.length > 0,
    push(chunk) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError('input reader: the chunk must be a Buffer');
      let text = pending + decoder.write(chunk);
      pending = '';
      const events = [];
      const drop = () => {
        draft = '';
        pasting = false;
        events.push({ type: 'interrupt' });
      };
      while (text) {
        if (pasting) {
          const end = text.indexOf(PASTE_END);
          const interrupted = text.indexOf(INTERRUPT);
          if (interrupted >= 0 && (end < 0 || interrupted < end)) {
            drop();
            text = text.slice(interrupted + 1);
          } else if (end >= 0) {
            paste(text.slice(0, end));
            pasting = false;
            text = text.slice(end + PASTE_END.length);
          } else {
            // Held back: the rest of the marker, or the line feed of a CR LF cut in two.
            const keep = partialEnd(text) || (text.endsWith('\r') ? 1 : 0);
            paste(text.slice(0, text.length - keep));
            pending = text.slice(text.length - keep);
            break;
          }
          continue;
        }
        if (text.startsWith(PASTE_START)) {
          pasting = true;
          text = text.slice(PASTE_START.length);
          continue;
        }
        const character = text[0];
        if (character === '\x1b') {
          if (PARTIAL_SEQUENCE.test(text) && text.length > 1) { pending = text; break; }
          const sequence = KEY_SEQUENCE.exec(text);
          // A lone ESC: it may begin a sequence whose rest has not arrived.
          if (!sequence) { pending = text; break; }
          text = text.slice(sequence[0].length);
          continue;
        }
        text = text.slice(1);
        if (character === INTERRUPT) drop();
        else if (character === '\r' || character === '\n') {
          if (draft) events.push({ type: 'submit', text: draft });
          draft = '';
        } else if (character === '\x7f' || character === '\b') draft = Array.from(draft).slice(0, -1).join('');
        else if (character === '\t' || character >= ' ') draft += character;
      }
      return events;
    },
  };
}
