/**
 * Program status reports (OSC 7501, Spec §10.3). `working` is repeated, because the host may begin
 * to listen after it was sent; leaving it always sends `idle`; `blocked` is never sent.
 */

const MODES = new Set(['ready', 'working', 'asking']);
const REPEAT_MS = 15_000;
const report = state => `\x1b]7501;state=${state}:app=crew\x1b\\`;

export function createReporter({ write }) {
  if (typeof write !== 'function') throw new TypeError('reports: write must be a function');
  let sent = null;
  let timer = null;

  function send(state) {
    if (state === sent) return;
    sent = state;
    clearInterval(timer);
    timer = state === 'working' ? setInterval(() => write(report('working')), REPEAT_MS) : null;
    write(report(state));
  }

  return {
    set(mode) {
      if (!MODES.has(mode)) throw new Error(`reports: unknown mode ${JSON.stringify(mode)}`);
      send(mode === 'working' ? 'working' : 'idle');
    },
    close() {
      send('idle');
    },
  };
}
