import { describe, expect, it } from 'vitest';
import { composeProblems, composeVersionProblem, includedServices, memoryProblem, publishedPorts } from '../src/services/checks.js';

// The shape `docker compose -p probe config --format json --no-path-resolution` prints (2.35).
const parsed = (db = {}, { cache = {}, volumes = {}, networks = {} } = {}) => ({
  name: 'probe',
  networks: { default: { name: 'probe_default', ipam: {} }, ...networks },
  volumes: { data: { name: 'probe_data' }, ...volumes },
  services: {
    db: {
      container_name: 'app-db',
      depends_on: { cache: { condition: 'service_started', required: true } },
      networks: { default: null },
      ports: [{ mode: 'ingress', target: 5432, published: '5432', protocol: 'tcp' }],
      volumes: [
        { type: 'volume', source: 'data', target: '/var/lib/data', volume: {} },
        { type: 'bind', source: './seed', target: '/seed' },
        { type: 'volume', target: '/anonymous' },
      ],
      ...db,
    },
    cache: { networks: { default: null }, ports: [{ target: 6379, published: '6380', protocol: 'tcp' }, { target: 9000, protocol: 'tcp' }], ...cache },
    web: { network_mode: 'host', ports: [{ target: 80, published: '80', protocol: 'tcp' }] },
  },
});
const check = (document, include = ['db']) => composeProblems({ parsed: document, include, probe: 'probe', composeDirectory: '/repo', worktree: '/repo' });
const bind = source => ({ volumes: [{ type: 'bind', source, target: '/x' }] });

describe('compose checks', () => {
  it('accepts fixed container names and published ports, which the override replaces', () => {
    expect(check(parsed())).toEqual([]);
  });

  it('follows depends_on and every other way one service starts another', () => {
    expect(includedServices(parsed(), ['db'])).toEqual(['db', 'cache']);
    for (const link of [{ network_mode: 'service:web' }, { links: ['web:alias'] }, { volumes_from: ['web:ro'] }]) {
      expect(includedServices(parsed({ depends_on: undefined, ...link }), ['db'])).toEqual(['db', 'web']);
    }
  });

  it('names a service that is not in the file', () => {
    expect(check(parsed(), ['db', 'nope'])).toEqual([expect.stringMatching(/"nope".*not in the compose file/)]);
  });

  it.each([
    ['host networking', parsed({ network_mode: 'host' }), /"db".*host networking/],
    ['an external volume', parsed({}, { volumes: { data: { name: 'shared', external: true } } }), /"db".*external volume "data"/],
    ['a volume with a fixed name', parsed({}, { volumes: { data: { name: 'fixed' } } }), /"db".*volume "data".*fixed name/],
    ['an external network', parsed({}, { networks: { default: { name: 'x', external: true } } }), /"db".*external network "default"/],
    ['a network with a fixed name', parsed({}, { networks: { default: { name: 'fixed' } } }), /"db".*network "default".*fixed name/],
    ['an absolute bind mount', parsed(bind('/srv/data')), /"db".*absolute bind mount.*\/srv\/data/],
    ['a bind mount from the home folder', parsed(bind('~/data')), /"db".*absolute bind mount/],
    ['a bind mount that leaves the worktree', parsed(bind('../data')), /"db".*bind mount.*outside the worktree/],
  ])('refuses %s', (_, document, finding) => {
    expect(check(document)).toEqual(expect.arrayContaining([expect.stringMatching(finding)]));
  });

  it('refuses them in a service reached through depends_on', () => {
    expect(check(parsed({}, { cache: { network_mode: 'host' } }))).toEqual([expect.stringMatching(/"cache".*host networking/)]);
  });

  it('leaves alone a service that is not started', () => {
    expect(check(parsed())).not.toEqual(expect.arrayContaining([expect.stringContaining('"web"')]));
  });

  it('lists every finding together', () => {
    const problems = check(parsed({ network_mode: 'host', volumes: [{ type: 'bind', source: '/a', target: '/a' }] }, { cache: { network_mode: 'host' } }));
    expect(problems).toHaveLength(3);
  });

  it('gives the ports each included service publishes', () => {
    expect(publishedPorts(parsed(), ['db', 'cache'])).toEqual({
      services: { db: [{ target: 5432, protocol: 'tcp' }], cache: [{ target: 6379, protocol: 'tcp' }, { target: 9000, protocol: 'tcp' }] },
      hostPorts: [5432, 6380],
    });
    const ranged = parsed({ ports: [{ target: 80, published: '8000-8002', protocol: 'tcp' }] });
    expect(publishedPorts(ranged, ['db']).hostPorts).toEqual([8000, 8001, 8002]);
  });

  it.each([
    ['services', { services: [] }], ['service "db"', { services: { db: null } }],
    ['ports', { services: { db: { ports: {} } } }], ['target', { services: { db: { ports: [{ protocol: 'tcp' }] } } }],
    ['published', { services: { db: { ports: [{ target: 1, published: 'x', protocol: 'tcp' }] } } }],
    ['volumes', { services: { db: { volumes: 'x' } } }], ['volume', { services: { db: { volumes: [{ type: 'bind' }] } } }],
    ['volume', { services: { db: { volumes: [{ type: 'volume', source: 'undeclared', target: '/x' }] } } }],
  ])('refuses configuration whose %s it cannot read', (what, document) => {
    expect(() => { check(document); publishedPorts(document, ['db']); }).toThrow(what);
  });
});

describe('memory and version', () => {
  it('refuses more than 75% of what Docker reports', () => {
    const MB = 1024 * 1024;
    expect(memoryProblem({ active: 3, memoryMb: 256, dockerBytes: 1024 * MB })).toBeNull();
    expect(memoryProblem({ active: 3, memoryMb: 257, dockerBytes: 1024 * MB })).toMatch(/771 MB.*75%.*1024 MB/);
    for (const [name, value] of [['active', 0], ['memoryMb', 0], ['dockerBytes', 0]]) {
      expect(() => memoryProblem({ active: 1, memoryMb: 128, dockerBytes: MB, [name]: value })).toThrow(name);
    }
  });

  it('needs Compose 2.24.4', () => {
    for (const good of ['2.24.4', 'v2.24.4', '2.35.1-desktop.1', '5.0.0']) expect(composeVersionProblem(good)).toBeNull();
    for (const old of ['2.24.3', '2.3.9', '1.29.2']) expect(composeVersionProblem(old)).toMatch(/2\.24\.4/);
    expect(() => composeVersionProblem('dev')).toThrow(/Compose version/);
  });
});
