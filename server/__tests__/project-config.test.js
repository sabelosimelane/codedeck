import { describe, expect, it } from 'vitest';
import { normalizeProject, normalizeProjects } from '../project-config.js';

describe('project config normalization', () => {
  it('defaults missing shelf and waiting fields to active work-area values', () => {
    expect(normalizeProject({ name: 'Alpha', path: '/tmp/alpha' })).toEqual({
      name: 'Alpha',
      path: '/tmp/alpha',
      shelved: false,
      shelvedAt: null,
      waiting: false,
      waitingAt: null,
      repositories: [],
      // Fields the cross-host workspace added: a project without them is a local Git repository.
      gitUrl: null,
      workspaceMode: 'repo',
      repoManifest: [],
      defaultHost: 'local',
      autoSync: true,
      locations: [{ host: 'local', path: '/tmp/alpha', repositories: [] }],
    });
  });

  it('keeps the other repositories a project lists', () => {
    const repositories = [{ name: 'mobile-app', path: '/tmp/group/mobile-app' }];
    expect(normalizeProject({ name: 'Alpha', path: '/tmp/group/backend', repositories }).repositories).toEqual(repositories);
  });

  it('preserves existing waiting metadata', () => {
    expect(normalizeProjects([{
      name: 'Beta',
      path: '/tmp/beta',
      waiting: true,
      waitingAt: '2026-05-11T10:00:00.000Z',
    }])).toEqual([{
      name: 'Beta',
      path: '/tmp/beta',
      shelved: false,
      shelvedAt: null,
      waiting: true,
      waitingAt: '2026-05-11T10:00:00.000Z',
      repositories: [],
      gitUrl: null,
      workspaceMode: 'repo',
      repoManifest: [],
      defaultHost: 'local',
      autoSync: true,
      locations: [{ host: 'local', path: '/tmp/beta', repositories: [] }],
    }]);
  });
});
