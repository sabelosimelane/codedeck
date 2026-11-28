export const EVAL_SETTINGS_HASH = '#settings/workflows/evals';
export const OPEN_EVAL_SETTINGS = 'codedeck-open-eval-settings';

export function openEvalSettings(detail) {
  window.dispatchEvent(new CustomEvent(OPEN_EVAL_SETTINGS, { detail }));
}

export function followEvalLink(event, detail) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  openEvalSettings(detail);
}
