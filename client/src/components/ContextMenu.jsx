import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const EDGE = 8;

// items: [{ label, icon, onSelect }]
export default function ContextMenu({ x, y, items, onClose }) {
  const ref = useRef(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const { width, height } = ref.current.getBoundingClientRect();
    setPosition({
      left: Math.max(EDGE, Math.min(x, window.innerWidth - width - EDGE)),
      top: Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE)),
    });
  }, [x, y]);

  useEffect(() => {
    const handlePress = (event) => {
      if (!ref.current?.contains(event.target)) onClose();
    };
    // Captured, so that Escape closes the menu and is not also typed into a terminal.
    const handleKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('mousedown', handlePress, true);
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('mousedown', handlePress, true);
      document.removeEventListener('keydown', handleKey, true);
    };
  }, [onClose]);

  return createPortal(
    // Keeps the focus where it was, such as in the terminal.
    <div ref={ref} onMouseDown={event => event.preventDefault()} style={{ ...menuStyle, ...position }}>
      {items.map(({ label, icon: Icon, onSelect }) => (
        <button
          key={label}
          type="button"
          onClick={() => { onClose(); onSelect(); }}
          style={menuItemStyle}
          title={label}
          onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
          onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
        >
          <Icon size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          {label}
        </button>
      ))}
    </div>,
    document.body,
  );
}

const menuStyle = {
  position: 'fixed',
  zIndex: 2000,
  background: 'var(--bg-sidebar)',
  border: '1px solid var(--border)',
  borderRadius: 6,
  boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
  padding: '4px 0',
  minWidth: 180,
};

const menuItemStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  padding: '6px 12px',
  border: 'none',
  background: 'transparent',
  color: 'var(--text-secondary)',
  fontSize: '12px',
  fontFamily: 'var(--font-mono)',
  cursor: 'pointer',
  textAlign: 'left',
};
