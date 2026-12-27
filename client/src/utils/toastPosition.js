// Where the notification stack goes: in the bottom right corner, or above the suggestion bars there.
const EDGE = 16;
const GAP = 8;

export const TOAST_CORNER = Object.freeze({ bottom: EDGE, right: EDGE, maxHeight: null });

const isDisplayed = rect => rect.width > 0 && rect.height > 0;

/**
 * The place of a stack in a window: above every displayed bar that shares its columns. `maxHeight` is
 * null unless the notifications (`contentHeight`) do not fit there and have to scroll.
 */
export function placeToasts({ stack, contentHeight, bars, windowHeight }) {
  const tops = bars
    .filter(bar => isDisplayed(bar) && bar.left < stack.right + GAP && bar.right > stack.left - GAP)
    .map(bar => bar.top);
  const bottom = Math.max(EDGE, Math.ceil(windowHeight - Math.min(windowHeight, ...tops) + GAP));
  const available = Math.max(0, windowHeight - bottom - EDGE);
  return { bottom, right: EDGE, maxHeight: contentHeight > available ? available : null };
}

/** The place of the stack element in the page as it is laid out now. */
export function measureToastPosition(element) {
  return placeToasts({
    stack: element.getBoundingClientRect(),
    contentHeight: element.scrollHeight,
    bars: [...document.querySelectorAll('.suggestion-bar')].map(bar => bar.getBoundingClientRect()),
    windowHeight: window.innerHeight,
  });
}

export const samePosition = (a, b) => a.bottom === b.bottom && a.right === b.right && a.maxHeight === b.maxHeight;
