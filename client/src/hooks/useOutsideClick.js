import { useRef } from 'react';

/**
 * Handlers for a modal's overlay that call `onOutside` for a click on the overlay itself.
 * A drag that starts inside the modal and ends outside it (selecting text, for one) also makes
 * the browser send a click to the overlay; the press tells the two apart.
 */
export function useOutsideClick(onOutside) {
  if (typeof onOutside !== 'function') throw new Error('outside click: onOutside must be a function');
  const pressedInside = useRef(false);
  return {
    onMouseDown: (event) => { pressedInside.current = event.target !== event.currentTarget; },
    onClick: (event) => {
      const startedInside = pressedInside.current;
      pressedInside.current = false;
      if (event.target === event.currentTarget && !startedInside) onOutside();
    },
  };
}
