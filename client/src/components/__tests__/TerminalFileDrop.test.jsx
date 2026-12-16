import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, fireEvent } from '@testing-library/react';
import React from 'react';

/**
 * Tests for terminal file drag-and-drop and clipboard paste.
 *
 * Validates:
 * - Drag-and-drop uploads file and injects quoted path into PTY
 * - Clipboard paste of files uploads and injects path
 * - Regular text paste is not intercepted (xterm.js handles it)
 * - Oversized file upload shows error toast, no path injected
 * - Drop zone overlay appears during drag and disappears on drop/leave
 * - Directory drops show error toast
 * - Multiple files inject space-separated quoted paths
 */

// --- Hoisted mock state ---

const mocks = vi.hoisted(() => ({
  ws: null,
  term: null,
  showToast: vi.fn(),
}));

global.ResizeObserver = class { observe() {} disconnect() {} };

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    constructor() {
      this.open = vi.fn((container) => {
        const screen = document.createElement('div');
        screen.className = 'xterm-test-screen';

        const textarea = document.createElement('textarea');
        textarea.className = 'xterm-helper-textarea';
        // Emulate xterm's native paste listeners, which stop bubbling before
        // ancestor React onPaste handlers can observe the event.
        textarea.addEventListener('paste', (event) => {
          event.stopPropagation();
        });

        screen.appendChild(textarea);
        container.appendChild(screen);
        this.textarea = textarea;
      });
      this.dispose = vi.fn();
      this.write = vi.fn((data, callback) => callback?.());
      this.focus = vi.fn();
      this.resize = vi.fn();
      this.scrollToBottom = vi.fn();
      this.refresh = vi.fn();
      this.clear = vi.fn();
      this.loadAddon = vi.fn();
      this.onData = vi.fn();
      this.onScroll = vi.fn();
      this.attachCustomKeyEventHandler = vi.fn();
      this.attachCustomWheelEventHandler = vi.fn();
      this.paste = vi.fn();
      this.buffer = { active: { cursorY: 0, baseY: 0, length: 30 } };
      this.rows = 30;
      this.cols = 120;
      mocks.term = this;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon { fit() {} }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-web-links', () => {
  class MockWebLinksAddon {}
  return { WebLinksAddon: MockWebLinksAddon };
});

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

vi.mock('../../utils/terminalAutoScroll', () => ({
  getTmuxHistoryScrollLines: () => 5,
  isTerminalViewportAtBottom: () => true,
  shouldBlockXtermWheelViewportFallback: () => false,
  shouldPauseAutoScrollOnWheel: () => false,
  shouldRouteWheelToTmuxHistory: () => false,
}));

vi.mock('../ToastContext', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

import Terminal from '../Terminal';

// No helper needed — WsMock constructor assigns mocks.ws directly

/** Mount Terminal and connect WebSocket. */
function mountAndConnect(host) {
  const result = render(<Terminal sessionId="s1" cwd="/tmp" host={host} isVisible={true} />);
  vi.advanceTimersByTime(16);
  mocks.ws.readyState = 1;
  mocks.ws.onopen?.();
    mocks.ws.onmessage?.({data:JSON.stringify({type:'session',attachmentId:'a',controllerId:'a',controlRevision:1,cols:120,rows:30,existing:false})});
    mocks.ws.onmessage?.({data:JSON.stringify({type:'attachment_ready'})});
  mocks.ws.send.mockClear();
  mocks.showToast.mockClear();
  return result;
}

function createFile(name, size = 100, type = 'image/png') {
  return new File([new ArrayBuffer(size)], name, { type });
}

// Flush microtask queue (async upload promises)
async function flushAsync() {
  // Multiple rounds to flush chained promises (fetch -> .json() -> ws.send)
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

function getPasteTarget(container) {
  return container.querySelector('.xterm-helper-textarea');
}

// --- Tests ---

describe('Terminal file drag-and-drop and paste', () => {
  let originalFetch;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.ws = null;
    mocks.term = null;
    mocks.showToast = vi.fn();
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

    originalFetch = global.fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  });

  describe('pane uploads', () => {
    const path = '/tmp/codedeck-drops/123-screen.png';
    const success = { ok: true, json: async () => ({ path, host: 'devbox' }) };

    async function transfer(container, kind, files = [createFile('screen.png')]) {
      const event = new Event(kind, { bubbles: true, cancelable: true });
      const paste = kind === 'paste';
      Object.defineProperty(event, paste ? 'clipboardData' : 'dataTransfer', { value: { files } });
      (paste ? getPasteTarget(container) : container.firstChild).dispatchEvent(event);
      await flushAsync();
    }

    it.each([null, {}, { error: 1 }, { error: 'Failed', detail: [] }])('reports malformed upload errors %#', async body => {
      global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => body });
      await transfer(mountAndConnect().container, 'drop');
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Invalid upload error response' });
      expect(mocks.ws.send).not.toHaveBeenCalled();
    });

    it('stops a batch if the pane changes host while copying', async () => {
      let finish;
      global.fetch = vi.fn(() => new Promise(resolve => { finish = resolve; }));
      const { container, rerender } = mountAndConnect('devbox');
      await transfer(container, 'paste', [createFile('one.png'), createFile('two.png')]);
      rerender(<Terminal sessionId="s1" cwd="/tmp" host="other" isVisible />);
      finish(success);
      await flushAsync();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(mocks.ws.send).not.toHaveBeenCalled();
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(/host changed/i) });
    });

    it.each(['paste', 'drop'])('routes %s to the current pane host after session metadata arrives', async kind => {
      global.fetch = vi.fn().mockResolvedValue(success);
      const { container, rerender } = mountAndConnect();
      rerender(<Terminal sessionId="s1" cwd="/tmp" host="devbox" isVisible />);
      await transfer(container, kind);
      const [url, { method, body }] = global.fetch.mock.calls[0];
      expect([url, method, body.get('host'), body.get('file').name])
        .toEqual(['/api/upload', 'POST', 'devbox', 'screen.png']);
      expect(mocks.ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'input', data: `"${path}"`, controlRevision: 1 })
      );
    });

    it.each([null, '', ' devbox', 12, 'a'.repeat(65), 'LOCAL'])('rejects invalid pane host %s before uploading', async host => {
      global.fetch = vi.fn().mockResolvedValue(success);
      await transfer(mountAndConnect(host).container, 'drop');
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Invalid terminal upload host' });
    });

    it.each([
      { path }, { path, host: 'other' }, { host: 'devbox' }, { host: 'devbox', path: 1 },
      { host: 'devbox', path: '/tmp/codedeck-drops/123-$(id)' }, { host: 'devbox', path: '/tmp/123-screen.png' },
    ])('rejects malformed success %# without injection', async result => {
      global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => result });
      await transfer(mountAndConnect('devbox').container, 'paste');
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(/Invalid upload response/) });
      expect(mocks.ws.send).not.toHaveBeenCalled();
    });

    it.each([{ host: 'other' }, { error: null }, { detail: ' ' }])('rejects malformed 502 %#', async fields => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false, status: 502,
        json: async () => ({ host: 'devbox', error: 'upload to host failed', detail: 'Disk full', ...fields }),
      });
      await transfer(mountAndConnect('devbox').container, 'drop');
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Invalid upload response for remote copy failure' });
      expect(mocks.ws.send).not.toHaveBeenCalled();
    });

    it('reports a 502 and injects no paths if the second copy fails', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce(success).mockResolvedValueOnce({
        ok: false, status: 502, json: async () => ({ host: 'devbox', error: 'upload to host failed', detail: 'Disk full' }),
      });
      await transfer(mountAndConnect('devbox').container, 'drop', [createFile('a.png'), createFile('b.png')]);
      expect(mocks.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Disk full' });
      expect(mocks.ws.send).not.toHaveBeenCalled();
    });
  });

  describe('drag-and-drop', () => {
    it('shows drop zone overlay on dragenter and hides on dragleave', () => {
      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      fireEvent.dragEnter(wrapper);
      expect(wrapper.textContent).toContain('Drop file to paste path');

      fireEvent.dragLeave(wrapper);
      expect(wrapper.textContent).not.toContain('Drop file to paste path');
    });

    it('uploads file on drop and injects quoted path into PTY', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ path: '/tmp/codedeck-drops/123-test.png' }),
      });

      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const file = createFile('test.png');
      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = global.fetch.mock.calls[0];
      expect(url).toBe('/api/upload');
      expect(opts.method).toBe('POST');

      expect(mocks.ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'input', data: '"/tmp/codedeck-drops/123-test.png"', controlRevision: 1 })
      );
    });

    it('uploads multiple files and injects space-separated quoted paths', async () => {
      let callCount = 0;
      global.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        const n = callCount;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ path: `/tmp/codedeck-drops/${n}-file${n}.png` }),
        });
      });

      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const file1 = createFile('file1.png');
      const file2 = createFile('file2.png');
      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file1, file2] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(mocks.ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'input', data: '"/tmp/codedeck-drops/1-file1.png" "/tmp/codedeck-drops/2-file2.png"', controlRevision: 1 })
      );
    });

    it('shows error toast when directory is dropped', async () => {
      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const dirFile = new File([], 'my-folder', { type: '' });
      Object.defineProperty(dirFile, 'size', { value: 0 });

      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [dirFile] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(mocks.showToast).toHaveBeenCalledWith({
        type: 'error',
        message: 'Directory uploads not supported',
      });
    });
  });

  describe('clipboard paste', () => {
    it('uploads pasted file and injects quoted path', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ path: '/tmp/codedeck-drops/456-screenshot.png' }),
      });

      const { container } = mountAndConnect();
      const pasteTarget = getPasteTarget(container);

      const file = createFile('screenshot.png');
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { files: [file], getData: vi.fn(() => '') },
      });
      pasteTarget.dispatchEvent(pasteEvent);

      await flushAsync();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(pasteEvent.defaultPrevented).toBe(true);
      expect(mocks.ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'input', data: '"/tmp/codedeck-drops/456-screenshot.png"', controlRevision: 1 })
      );
    });

    it('routes text-only paste through xterm before the nested terminal stops propagation', () => {
      const { container } = mountAndConnect();
      const pasteTarget = getPasteTarget(container);

      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: {
          files: [],
          getData: vi.fn((type) => (type === 'text/plain' ? 'first line\r\nsecond line\r\n' : '')),
        },
      });
      pasteTarget.dispatchEvent(pasteEvent);

      expect(pasteEvent.defaultPrevented).toBe(true);
      expect(mocks.term.paste).toHaveBeenCalledWith('first line\r\nsecond line\r\n');
      const inputSends = mocks.ws.send.mock.calls.filter(([arg]) => arg.includes('"type":"input"'));
      expect(inputSends).toHaveLength(0);
    });
  });

  describe('error handling', () => {
    it('shows error toast when upload returns 413 (file too large)', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 413,
        json: () => Promise.resolve({ error: 'File too large (max 20MB)' }),
      });

      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const file = createFile('huge.bin', 100);
      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(mocks.showToast).toHaveBeenCalledWith({
        type: 'error',
        message: 'File too large (max 20MB)',
      });

      const inputSends = mocks.ws.send.mock.calls.filter(
        ([arg]) => arg.includes('"type":"input"')
      );
      expect(inputSends).toHaveLength(0);
    });

    it('shows error toast when upload fails (network error)', async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const file = createFile('test.png');
      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(mocks.showToast).toHaveBeenCalledWith({
        type: 'error',
        message: 'Network error',
      });
    });

    it('reports malformed upload JSON without exposing the response', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.reject(new Error('not json')),
      });

      const { container } = mountAndConnect();
      const wrapper = container.firstChild;

      const file = createFile('test.png');
      const dropEvent = new Event('drop', { bubbles: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [file] },
      });
      wrapper.dispatchEvent(dropEvent);

      await flushAsync();

      expect(mocks.showToast).toHaveBeenCalledWith({
        type: 'error',
        message: 'Invalid upload response JSON',
      });
    });
  });
});
