// A link is text a program printed, so only http(s) and files are ever opened.
export function parseTerminalLink(uri) {
  if (typeof uri !== 'string' || !uri.trim()) throw new TypeError('Terminal link must be a non-empty string');
  const other = { kind: 'other', target: uri };
  let url;
  try {
    url = new URL(uri);
  } catch {
    return other; // Not an absolute URL: it can be copied, never opened.
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'url', target: uri };
  if (url.protocol !== 'file:') return other;
  try {
    // The host is the machine that printed the link; the terminal knows which one that is.
    // Agents add a position to a path (index.js:12:3), which is no part of the file's name.
    return { kind: 'file', target: decodeURIComponent(url.pathname).replace(/(:\d+){1,2}$/, '') };
  } catch {
    return other; // A malformed escape names no file.
  }
}

// On macOS a Ctrl-click is a right click.
const isSecondary = event => event.button !== 0 || event.ctrlKey;

// Knows the link under the pointer. A plain click opens it; a right click asks for its menu and
// is kept from xterm, which would report it to tmux and the agent.
export function createTerminalLinks({ element, isSelecting, onOpen, onHover, onMenu }) {
  if (!(element instanceof HTMLElement)) throw new TypeError('element must be an HTMLElement');
  for (const [name, callback] of Object.entries({ isSelecting, onOpen, onHover, onMenu })) {
    if (typeof callback !== 'function') throw new TypeError(`${name} must be a function`);
  }
  let hovered = null;
  const setHovered = link => {
    hovered = link;
    onHover(link);
  };
  const press = event => {
    if (!hovered || isSelecting() || !isSecondary(event)) return;
    event.preventDefault(); // Else the press takes the focus from the terminal.
    event.stopPropagation();
  };
  const contextMenu = event => {
    if (!hovered || isSelecting()) return;
    event.preventDefault();
    event.stopPropagation();
    onMenu({ x: event.clientX, y: event.clientY, link: hovered });
  };
  element.addEventListener('mousedown', press, true);
  element.addEventListener('contextmenu', contextMenu, true);
  return {
    activate(event, uri) {
      // xterm activates on any button, and at the end of an Option-drag that selects the link's text.
      if (isSecondary(event) || event.altKey || isSelecting()) return;
      onOpen(parseTerminalLink(uri));
    },
    hover: (_event, uri) => setHovered(parseTerminalLink(uri)),
    leave: () => setHovered(null),
    dispose() {
      element.removeEventListener('mousedown', press, true);
      element.removeEventListener('contextmenu', contextMenu, true);
      setHovered(null);
      onMenu(null);
    },
  };
}
