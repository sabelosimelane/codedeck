import { describe, expect, it } from 'vitest';
import { exportLines, overrideFile, renderEnv, templateReferences } from '../src/services/templates.js';

const env = {
  DATABASE_URL: 'postgres://app@127.0.0.1:${services.db.5432}/app',
  APP_URL: 'http://127.0.0.1:${ports.APP_PORT}/${ports.APP_PORT}',
  PLAIN: 'a $HOME b',
};

describe('env templates', () => {
  it('puts in the ports Docker chose and the ports of `ports`, which are variables too', () => {
    expect(renderEnv(env, { services: { db: { 5432: 55001 } }, ports: { APP_PORT: 20001 } })).toEqual({
      APP_PORT: '20001',
      DATABASE_URL: 'postgres://app@127.0.0.1:55001/app',
      APP_URL: 'http://127.0.0.1:20001/20001',
      PLAIN: 'a $HOME b',
    });
  });

  it('lists every unknown service and port', () => {
    let problems;
    try {
      renderEnv({ A: '${services.cache.6379}', B: '${services.db.9999}', C: '${ports.NOPE}' }, { services: { db: { 5432: 1 } }, ports: {} });
    } catch (error) {
      problems = error.problems;
    }
    expect(problems).toEqual([
      expect.stringMatching(/env\.A: .*service "cache"/),
      expect.stringMatching(/env\.B: .*port 9999.*"db"/),
      expect.stringMatching(/env\.C: .*"NOPE"/),
    ]);
  });

  it('reads a service name that holds a dot', () => {
    expect(templateReferences('${services.a.b.80}').references).toEqual([{ kind: 'service', service: 'a.b', port: 80, written: '${services.a.b.80}' }]);
  });

  it('writes export lines a shell reads back exactly', async () => {
    const { execFileSync } = await import('node:child_process');
    const value = `it's "$HOME" \`x\` \\\nsecond`;
    const lines = exportLines({ A: value });
    expect(execFileSync('/bin/sh', ['-c', `${lines}printf %s "$A"`], { encoding: 'utf8' })).toBe(value);
    expect(() => exportLines({ 'A;rm': 'x' })).toThrow(/variable name/);
  });
});

describe('the compose override', () => {
  it('drops fixed names and lets Docker choose every host port', () => {
    expect(overrideFile({ db: [{ target: 5432, protocol: 'tcp' }, { target: 53, protocol: 'udp' }], cache: [] })).toBe([
      'services:',
      '  "db":',
      '    container_name: !reset null',
      '    ports: !override ["127.0.0.1::5432","127.0.0.1::53/udp"]',
      '  "cache":',
      '    container_name: !reset null',
      '    ports: !override []',
      '',
    ].join('\n'));
  });

  it('refuses a port that is not one', () => {
    expect(() => overrideFile({ db: [{ target: 0, protocol: 'tcp' }] })).toThrow(/db.*port/);
    expect(() => overrideFile({ db: [{ target: 80, protocol: 'x"y' }] })).toThrow(/db.*protocol/);
    expect(() => overrideFile({})).toThrow(/service/);
  });
});
