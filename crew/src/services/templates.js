/** `env` templates and the compose override (Spec §5.2, §6.2). */
import { ProblemsError } from '../errors.js';
import { demand, integer, isObject } from '../guard.js';

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a template refers to, and what in it looks like a reference but is none. */
export function templateReferences(template) {
  demand(typeof template === 'string', 'a template must be text');
  const references = [];
  const malformed = [];
  for (const [written, inner, closed] of template.matchAll(/\$\{([^}]*)(\}?)/g)) {
    const service = /^services\.(.+)\.([1-9]\d{0,4})$/.exec(inner);
    const port = /^ports\.([A-Z0-9_]+)$/.exec(inner);
    if (closed && service && Number(service[2]) <= 65535) references.push({ kind: 'service', service: service[1], port: Number(service[2]), written });
    else if (closed && port) references.push({ kind: 'port', name: port[1], written });
    else malformed.push(written);
  }
  return { references, malformed };
}

const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

/** The environment of one copy of the project: the ports of `ports`, then `env` with every port put in. */
export function renderEnv(env, { services, ports }) {
  demand(isObject(env) && isObject(services) && isObject(ports), 'renderEnv needs env, services and ports');
  const problems = [];
  const result = {};
  for (const [name, port] of Object.entries(ports)) result[name] = String(integer(port, `port ${name}`, 1, 65535));
  for (const [name, template] of Object.entries(env)) {
    const { references, malformed } = templateReferences(template);
    for (const written of malformed) problems.push(`env.${name}: ${written} is not a reference`);
    let value = template;
    for (const reference of references) {
      let found;
      if (reference.kind === 'port') {
        found = own(ports, reference.name);
        if (found === undefined) problems.push(`env.${name}: there is no port "${reference.name}"`);
      } else {
        const service = own(services, reference.service);
        found = service && own(service, reference.port);
        if (!service) problems.push(`env.${name}: there is no included service "${reference.service}"`);
        else if (found === undefined) problems.push(`env.${name}: port ${reference.port} is not published by the service "${reference.service}"`);
      }
      if (found !== undefined) value = value.split(reference.written).join(String(found));
    }
    result[name] = value;
  }
  if (problems.length > 0) throw new ProblemsError('env cannot be filled in', problems);
  return result;
}

export function exportLines(env) {
  demand(isObject(env), 'exportLines needs the environment');
  return Object.entries(env).map(([name, value]) => {
    demand(VARIABLE.test(name), 'exportLines: a variable name is not one');
    demand(typeof value === 'string', `exportLines: ${name} must be text`);
    return `export ${name}='${value.split("'").join("'\\''")}'\n`;
  }).join('');
}

/** `services` maps each service to the ports it publishes: `[{ target, protocol }]`. */
export function overrideFile(services) {
  demand(isObject(services) && Object.keys(services).length > 0, 'the override needs a service');
  const lines = ['services:'];
  for (const [name, ports] of Object.entries(services)) {
    const published = ports.map(({ target, protocol }) => {
      integer(target, `service ${name}: port`, 1, 65535);
      demand(['tcp', 'udp', 'sctp'].includes(protocol), `service ${name}: protocol must be tcp, udp or sctp`);
      return `127.0.0.1::${target}${protocol === 'tcp' ? '' : `/${protocol}`}`;
    });
    lines.push(`  ${JSON.stringify(name)}:`, '    container_name: !reset null', `    ports: !override ${JSON.stringify(published)}`);
  }
  return `${lines.join('\n')}\n`;
}
