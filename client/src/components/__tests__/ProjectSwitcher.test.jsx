import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import ProjectSwitcher from '../ProjectSwitcher';

vi.mock('lucide-react', () => ({
  Search: () => null,
}));

describe('ProjectSwitcher', () => {
  it('includes waiting projects and marks their state', () => {
    const onSelect = vi.fn();

    render(
      <ProjectSwitcher
        projects={[
          { name: 'Alpha', path: '/tmp/alpha' },
          { name: 'Beta', path: '/tmp/beta', waiting: true },
        ]}
        onSelect={onSelect}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Beta')).toBeTruthy();
    expect(screen.getByText('Waiting')).toBeTruthy();

    fireEvent.click(screen.getByText('Beta'));
    expect(onSelect).toHaveBeenCalledWith({ name: 'Beta', path: '/tmp/beta', waiting: true });
  });

  it('stays open when a text selection drag ends on the overlay, and closes on a click outside', () => {
    const onClose = vi.fn();
    const { container } = render(<ProjectSwitcher projects={[{ name: 'Gamma', path: '/tmp/gamma' }]} onSelect={vi.fn()} onClose={onClose} />);
    const overlay = container.firstChild;
    fireEvent.mouseDown(container.querySelector('input'));
    fireEvent.click(overlay);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
