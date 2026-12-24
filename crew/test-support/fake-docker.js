// An in-memory stand-in for the `docker` command: records every call and answers as Docker 29 / Compose 2.35 do.
export const SECRET = 'planted-secret-7f3a';

export function composeDocument(project) {
  return {
    name: project,
    networks: { default: { name: `${project}_default`, ipam: {} } },
    volumes: { data: { name: `${project}_data` } },
    services: {
      db: {
        container_name: 'app-db',
        environment: { DB_PASSWORD: SECRET },
        ports: [{ mode: 'ingress', target: 5432, published: '5432', protocol: 'tcp' }],
        volumes: [{ type: 'volume', source: 'data', target: '/var/lib/data', volume: {} }],
      },
    },
  };
}

export function fakeDocker(state = {}) {
  Object.assign(state, {
    calls: [], projects: new Set(), volumeProjects: new Set(), nextPort: 55001, ports: new Map(),
    version: '2.35.1', memory: 8 * 1024 ** 3, document: composeDocument, fail: {}, ...state,
  });
  const ok = stdout => ({ code: 0, stdout, stderr: '' });
  const docker = async (args, options = {}) => {
    state.calls.push({ args, cwd: options.cwd, env: options.env });
    if (state.missing) return { code: null, stdout: '', stderr: '', missing: true };
    const project = args[args.indexOf('-p') + 1];
    const verb = args[0] === 'compose' ? args.find(a => ['version', 'config', 'up', 'port', 'ps', 'down', 'ls'].includes(a)) : args[0];
    if (state.fail[verb]) return { code: 1, stdout: `${SECRET}\n`, stderr: state.fail[verb] };
    switch (verb) {
      case 'version': return ok(`${state.version}\n`);
      case 'info': return ok(`${state.memory}\n`);
      case 'config': return ok(JSON.stringify(state.document(project)));
      case 'up': state.projects.add(project); return ok('');
      case 'port': {
        const key = `${project}/${args.at(-2)}/${args.at(-1)}`;
        if (!state.projects.has(project)) return { code: 1, stdout: '', stderr: 'no container found' };
        if (!state.ports.has(key)) state.ports.set(key, state.nextPort++);
        return ok(`127.0.0.1:${state.ports.get(key)}\n`);
      }
      case 'ps': return ok(state.projects.has(project)
        ? `${JSON.stringify({ Service: 'db', State: 'running', Health: 'healthy', Publishers: [{ PublishedPort: 55001, TargetPort: 5432, Protocol: 'tcp' }] })}\n` : '');
      case 'down': state.projects.delete(project); state.volumeProjects.delete(project); return ok('');
      case 'ls': return ok(JSON.stringify([...state.projects].map(Name => ({ Name, Status: 'running(1)' }))));
      case 'volume': return ok([...state.volumeProjects, 'other'].map(name => `${name}\n`).join(''));
      default: throw new Error(`fake docker: ${args.join(' ')}`);
    }
  };
  return { docker, state, verbs: () => state.calls.map(c => c.args[0] === 'compose' ? c.args.find(a => ['version', 'config', 'up', 'port', 'ps', 'down', 'ls'].includes(a)) : c.args[0]) };
}
