import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import SyncConflictDialog from './SyncConflictDialog.jsx';

describe('SyncConflictDialog', () => {
  it('names a branch whose upstream was deleted on the remote', () => {
    const conflict = {
      host: 'local',
      results: [{ status: 'blocked', code: 'upstream_gone', repository: 'ops', repoPath: '/x/ops', branch: 'feature/fix', message: 'Branch "feature/fix" tracks origin/release/old, which no longer exists on the remote.' }],
    };
    render(<SyncConflictDialog conflict={conflict} onProceed={() => {}} onCancel={() => {}} />);
    expect(screen.getByText('Upstream branch deleted on the remote')).toBeTruthy();
  });
});
