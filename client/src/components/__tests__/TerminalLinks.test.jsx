import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, screen, act, cleanup } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  ws: null,
  term: null,
  termOptions: null,
  showToast: vi.fn(),
  webLinksHandler: null,
  webLinksOptions: null,
  openEditor: vi.fn(),
  openFilePreviewTab: vi.fn(),
}));

let resizeCallback;
global.ResizeObserver = class { constructor(callback) { resizeCallback = callback; } observe() {} disconnect() {} };

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    constructor(options) {
      mocks.termOptions = options;
      this.open = vi.fn(element => { this.element = element; });
      this.dispose = vi.fn();
      this.write = vi.fn((_data, callback) => callback?.());
      this.focus = vi.fn();
      this.resize = vi.fn();
      this.scrollToBottom = vi.fn();
      this.refresh = vi.fn();
      this.clear = vi.fn();
      this.loadAddon = vi.fn();
      this.parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
      this.hasSelection = () => true;
      this.getSelection = () => 'docs/todos/security-deposit-ledger-frontend.md';
      this.clearSelection = vi.fn();
      this.onSelectionChange = vi.fn();
      this.onData = vi.fn();
      this.onScroll = vi.fn();
      this.attachCustomKeyEventHandler = vi.fn();
      this.attachCustomWheelEventHandler = vi.fn();
      this.buffer = { active: { type: 'normal', viewportY: 24, baseY: 24, length: 60 } };
      this.rows = 30;
      this.cols = 120;
      mocks.term = this;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon { fit() {} },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon { constructor(handler, options) { mocks.webLinksHandler = handler; mocks.webLinksOptions = options; } },
}));

vi.mock('../../utils/terminalResume', () => ({
  shouldResumeFromSessionHandshake: () => false,
}));

vi.mock('../../utils/terminalWsUrl', () => ({
  buildTerminalWebSocketUrl: () => 'ws://localhost/ws/terminal',
}));

vi.mock('../../utils/terminalVisibility', () => ({
  shouldSyncVisibleTerminal: () => true,
  shouldWriteTerminalViewport: () => true,
}));

vi.mock('../../theme', () => ({
  XTERM_THEMES: { dark: {}, light: {} },
  THEME_CHANGE_EVENT: 'codedeck-theme-change',
  getResolvedTheme: () => 'dark',
}));

vi.mock('../ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

vi.mock('../../utils/openEditor', () => ({ openEditor: mocks.openEditor }));
vi.mock('../../utils/fileActions', () => ({ openFilePreviewTab: mocks.openFilePreviewTab }));

import Terminal from '../Terminal';

function mountTerminal(props = {}) {
  render(<Terminal sessionId="s1" cwd="/tmp" isVisible={true} runtimeType="pty" {...props} />);
  vi.advanceTimersByTime(16);
}

function spyOnLinkOpens() {
  const opened = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
    opened.push({ href: this.href, target: this.target, rel: this.rel });
  });
  return opened;
}

describe('Terminal link activation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.ws = null;
    mocks.term = null;
    mocks.termOptions = null;
    mocks.showToast = vi.fn();
    mocks.openEditor.mockReset();
    mocks.openFilePreviewTab.mockReset();

    class WsMock {
      constructor() {
        this.readyState = 0;
        this.send = vi.fn();
        this.close = vi.fn();
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        mocks.ws = this;
      }
    }

    WsMock.CONNECTING = 0;
    WsMock.OPEN = 1;
    WsMock.CLOSING = 2;
    WsMock.CLOSED = 3;
    global.WebSocket = WsMock;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens OSC 8 hyperlinks in a new tab without a confirm dialog', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const opened = spyOnLinkOpens();
    mountTerminal();
    const { linkHandler } = mocks.termOptions;
    linkHandler.activate(new MouseEvent('mouseup'), 'https://gitlab.com/org/repo/-/merge_requests/232');
    expect(confirm).not.toHaveBeenCalled();
    expect(opened).toEqual([{ href: 'https://gitlab.com/org/repo/-/merge_requests/232', target: '_blank', rel: 'noopener' }]);
  });

  it('opens plain-text URLs the same way', () => {
    const opened = spyOnLinkOpens();
    mountTerminal();
    mocks.webLinksHandler(new MouseEvent('mouseup'), 'https://example.com/path');
    expect(opened).toEqual([{ href: 'https://example.com/path', target: '_blank', rel: 'noopener' }]);
  });

  const FILE_URI = 'file://laptop.example/tmp/handoff.md';
  const hover = uri => act(() => mocks.termOptions.linkHandler.hover(new MouseEvent('mousemove'), uri));
  const rightClick = () => {
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 });
    const reachedXterm = vi.fn();
    const inner = mocks.term.element.appendChild(document.createElement('div'));
    inner.addEventListener('mousedown', reachedXterm);
    act(() => { inner.dispatchEvent(press); });
    fireEvent.contextMenu(inner, { clientX: 40, clientY: 50 });
    return { reachedXterm, press };
  };
  const stubClipboard = writeText => Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  it('opens a file link in the editor on the host of the terminal', () => {
    const opened = spyOnLinkOpens();
    mountTerminal({ host: 'devbox' });
    const { linkHandler } = mocks.termOptions;
    expect(linkHandler.allowNonHttpProtocols).toBe(true);
    linkHandler.activate(new MouseEvent('mouseup'), FILE_URI);
    expect(mocks.openEditor).toHaveBeenCalledExactlyOnceWith('/tmp/handoff.md', 'devbox', mocks.showToast);
    expect(opened).toEqual([]);
  });

  it('leaves file links off on the phone, which has no editor', () => {
    mountTerminal({ mobile: true });
    expect(mocks.termOptions.linkHandler.allowNonHttpProtocols).toBe(false);
  });

  it('never opens a link of another kind, and says so', () => {
    const opened = spyOnLinkOpens();
    mountTerminal();
    mocks.termOptions.linkHandler.activate(new MouseEvent('mouseup'), 'javascript:alert(1)');
    expect(opened).toEqual([]);
    expect(mocks.openEditor).not.toHaveBeenCalled();
    expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it.each([{ button: 2 }, { button: 0, ctrlKey: true }, { button: 0, altKey: true }])('does not open a link for %o', init => {
    const opened = spyOnLinkOpens();
    mountTerminal();
    mocks.termOptions.linkHandler.activate(new MouseEvent('mouseup', init), FILE_URI);
    mocks.webLinksHandler(new MouseEvent('mouseup', init), 'https://example.com/');
    expect(mocks.openEditor).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it('shows where a link goes while the pointer is on it', () => {
    mountTerminal();
    const before = mocks.term.element.title;
    hover(FILE_URI);
    expect(mocks.term.element.title).toContain('/tmp/handoff.md');
    act(() => mocks.termOptions.linkHandler.leave());
    expect(mocks.term.element.title).toBe(before);
  });

  it('copies the path of a file link from its menu, without the press reaching the agent', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    mountTerminal();
    hover(FILE_URI);
    const { reachedXterm } = rightClick();
    expect(reachedXterm).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy path' })); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('/tmp/handoff.md');
    expect(mocks.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Path copied' });
    expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull();
  });

  it('opens a file link from its menu, in the editor or as a preview', () => {
    mountTerminal();
    hover(FILE_URI);
    rightClick();
    fireEvent.click(screen.getByRole('button', { name: 'Open in editor' }));
    expect(mocks.openEditor).toHaveBeenCalledWith('/tmp/handoff.md', 'local', mocks.showToast);
    rightClick();
    fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
    expect(mocks.openFilePreviewTab).toHaveBeenCalledWith('/tmp/handoff.md', 'local');
  });

  it('opens and copies a plain-text URL from its menu', async () => {
    const opened = spyOnLinkOpens();
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    mountTerminal();
    act(() => mocks.webLinksOptions.hover(new MouseEvent('mousemove'), 'https://example.com/path'));
    rightClick();
    fireEvent.click(screen.getByRole('button', { name: 'Open link' }));
    expect(opened).toHaveLength(1);
    rightClick();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy link' })); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://example.com/path');
  });

  it('reports a clipboard that refuses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubClipboard(vi.fn().mockRejectedValue(new Error('denied')));
    mountTerminal();
    hover(FILE_URI);
    rightClick();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy path' })); });
    expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('closes the menu on Escape, which does not interrupt the agent', () => {
    mountTerminal();
    hover(FILE_URI);
    rightClick();
    const reachedXterm = vi.fn();
    mocks.term.element.addEventListener('keydown', reachedXterm);
    fireEvent.keyDown(mocks.term.element, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull();
    expect(reachedXterm).not.toHaveBeenCalled();
  });

  it('keeps the keyboard in the terminal while its menu opens', () => {
    mountTerminal();
    hover(FILE_URI);
    expect(rightClick().press.defaultPrevented).toBe(true);
  });

  it('leaves a right click beside a link to the terminal', () => {
    mountTerminal();
    const { reachedXterm } = rightClick();
    expect(reachedXterm).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Copy path' })).toBeNull();
  });
});
