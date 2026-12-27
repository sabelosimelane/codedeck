// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SuggestionBar from '../SuggestionBar.jsx';
import { ToastProvider, useToast } from '../ToastContext.jsx';

const EDGE = 16;
const TOAST_WIDTH = 360;
const suggestion = { type: 'suggestion_state', state: 'visible', id: 'example-1', text: 'Compare the failure on the base branch.' };

// jsdom has no layout: each pane carries its bar's rectangle, and the stack is laid out from its own style.
let panes;
let stackHeight;
let setPanes;

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
const EMPTY = rect(0, 0, 0, 0);
const stack = () => document.querySelector('.toast-stack');

function stackRect() {
  const { bottom, right, maxHeight } = stack().style;
  const height = Math.min(stackHeight, maxHeight === '' ? Infinity : parseFloat(maxHeight));
  const lower = window.innerHeight - parseFloat(bottom);
  return rect(window.innerWidth - parseFloat(right) - TOAST_WIDTH, lower - height, TOAST_WIDTH, height);
}

/** Insert and Dismiss of a bar: two buttons at its right end, vertically centered. */
function buttonCenters({ left, top, width, height }) {
  return [left + width - 40, left + width - 160].map(x => ({ x, y: top + height / 2 }));
}

function covered(barRect) {
  if (!stack()) return false;
  const box = stackRect();
  return buttonCenters(barRect).some(({ x, y }) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
}

function Harness() {
  const [current, setCurrent] = React.useState(panes);
  const { showToast } = useToast();
  setPanes = next => { panes = next; setCurrent(next); };
  return (
    <>
      <button onClick={() => showToast({ message: 'Settings saved' })}>Save</button>
      {current.map((pane, index) => pane && (
        <div key={index} data-pane={index}>
          <SuggestionBar state={suggestion} inserting={false} onInsert={() => {}} onDismiss={() => {}} />
        </div>
      ))}
    </>
  );
}

const frame = () => act(() => { vi.advanceTimersByTime(50); });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
const show = initial => { panes = initial; render(<ToastProvider><Harness /></ToastProvider>); };
const resizeWindow = (width, height) => { window.innerWidth = width; window.innerHeight = height; };

const original = { width: window.innerWidth, height: window.innerHeight };
beforeEach(() => {
  vi.useFakeTimers();
  stackHeight = 40;
  resizeWindow(1440, 900);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function measure() {
    if (this === stack()) return stackRect();
    if (this.classList.contains('suggestion-bar')) return panes[Number(this.closest('[data-pane]').dataset.pane)] ?? EMPTY;
    return EMPTY;
  });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function measure() {
    return this === stack() ? stackHeight : 0;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resizeWindow(original.width, original.height);
});

describe('a notification beside the suggestion bar', () => {
  it.each([
    ['1440, right pane', 1440, rect(840, 850, 600, 50)],
    ['1440, right pane with the sessions reversed', 1440, rect(841, 832, 599, 68)],
    ['1024, right pane, wrapped', 1024, rect(630, 790, 394, 110)],
  ])('leaves both buttons free at %s', (_, width, bar) => {
    resizeWindow(width, 900);
    show([null, bar]);
    save();

    expect(screen.getByText('Settings saved')).toBeTruthy();
    expect(covered(bar)).toBe(false);
    expect(stackRect().bottom).toBeLessThan(bar.top);
  });

  it('stays in the corner when the bar is in the left pane', () => {
    const bar = rect(240, 850, 600, 50);
    show([bar, null]);
    save();
    expect(covered(bar)).toBe(false);
    expect(stack().style.bottom).toBe(`${EDGE}px`);
  });

  it('leaves the bar alone once the notification is gone', () => {
    const bar = rect(840, 850, 600, 50);
    show([null, bar]);
    save();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(stack()).toBeNull();
    expect(covered(bar)).toBe(false);
  });

  it('keeps its own dismiss button active and its full time', () => {
    show([null, rect(840, 850, 600, 50)]);
    save();
    act(() => { vi.advanceTimersByTime(2900); });
    const dismiss = screen.getByTitle('Dismiss notification');
    expect(dismiss.parentElement.style.pointerEvents).toBe('auto');
    fireEvent.click(dismiss);
    expect(screen.queryByText('Settings saved')).toBeNull();
  });
});

describe('while a notification shows', () => {
  it('follows a bar that appears, grows, moves and leaves', () => {
    show([null, null]);
    save();
    expect(stack().style.bottom).toBe(`${EDGE}px`);

    for (const bar of [rect(840, 850, 600, 50), rect(840, 760, 600, 140), rect(1100, 700, 340, 200)]) {
      act(() => setPanes([null, bar]));
      frame();
      expect(covered(bar)).toBe(false);
      expect(stackRect().bottom).toBeLessThan(bar.top);
    }

    act(() => setPanes([rect(0, 850, 700, 50), null]));
    frame();
    expect(stack().style.bottom).toBe(`${EDGE}px`);
  });

  it('follows a bar that moves without React, as on a window resize or a dragged divider', () => {
    show([null, rect(840, 850, 600, 50)]);
    save();
    resizeWindow(1024, 600);
    panes = [null, rect(600, 500, 424, 100)];
    frame();
    expect(covered(panes[1])).toBe(false);
    expect(stackRect().bottom).toBeLessThan(500);
  });

  it('clears every visible bar it could overlap and ignores one without a size', () => {
    const bars = [rect(700, 780, 380, 120), rect(1080, 850, 360, 50), EMPTY];
    show(bars);
    save();
    expect(covered(bars[0])).toBe(false);
    expect(covered(bars[1])).toBe(false);
    expect(stackRect().bottom).toBeLessThan(780);
  });

  it('ignores the bar of a hidden tab', () => {
    show([EMPTY]);
    save();
    expect(stack().style.bottom).toBe(`${EDGE}px`);
  });

  it('keeps a stack too high for the space above the bar in the window, scrolled to the newest', () => {
    resizeWindow(1024, 400);
    stackHeight = 320;
    const bar = rect(600, 220, 424, 180);
    show([null, bar]);
    save();
    expect(covered(bar)).toBe(false);
    expect(stackRect().top).toBeGreaterThanOrEqual(0);
    expect(stackRect().height).toBeGreaterThan(100);
    expect(stack().style.overflowY).toBe('auto');
    expect(stack().style.pointerEvents).toBe('auto');
    expect(stack().scrollTop).toBe(-320);

    act(() => setPanes([null, null]));
    frame();
    expect(stack().style.maxHeight).toBe('');
    expect(stack().style.pointerEvents).toBe('none');
  });

  it('stops measuring with the last notification and on unmount', () => {
    show([null, rect(840, 850, 600, 50)]);
    save();
    expect(vi.getTimerCount()).toBe(2); // its lifetime and the next measurement
    act(() => { vi.advanceTimersByTime(3000); });
    expect(vi.getTimerCount()).toBe(0);

    save();
    cleanup();
    expect(vi.getTimerCount()).toBe(1); // only its lifetime
  });
});
