import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkFiles, findEmptyCatches, listSourceFiles } from '../../scripts/check-empty-catches.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'check-empty-catches.mjs');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'empty-catches-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const kinds = (source, filename = 'order.js') => findEmptyCatches(source, filename).map(found => found.kind);

describe('findEmptyCatches: refused', () => {
  it.each([
    ['try { save(); } catch {}'],
    ['try { save(); } catch (err) {}'],
    ['try { save(); } catch (err) {\n\n}'],
    ['try { save(); } catch {} finally { close(); }'],
    ['async function f() { try { await save(); } catch {} }'],
  ])('an empty catch block: %s', source => {
    expect(kinds(source)).toEqual(['empty catch block']);
  });

  it.each([
    ['save().catch(() => {});'],
    ['save().catch(err => {});'],
    ['save().catch(async () => {});'],
    ['save().catch(function () {});'],
    ['save().catch(function ignore(err) {});'],
    ['save()?.catch(() => {});'],
    ["save()['catch'](() => {});"],
    ['Promise.resolve(audio.close()).catch(() => {});'],
    ['save().then(done).catch(() => {\n});'],
  ])('an empty .catch() handler: %s', source => {
    expect(kinds(source)).toEqual(['empty .catch() rejection handler']);
  });

  it('an empty second argument of .then()', () => {
    expect(kinds('ready.then(start, () => {});')).toEqual(['empty .then() rejection handler']);
  });

  it('reports the line and column of each one, in file order', () => {
    const source = ['try {', '  save();', '} catch {}', '', 'save()', '  .catch(() => {});'].join('\n');
    expect(findEmptyCatches(source, 'order.js')).toEqual([
      { line: 3, column: 3, kind: 'empty catch block' },
      { line: 6, column: 10, kind: 'empty .catch() rejection handler' },
    ]);
  });

  it('finds them in JSX, in a CommonJS file and inside nested functions', () => {
    expect(kinds('const View = () => <button onClick={() => save().catch(() => {})}>Save</button>;', 'View.jsx')).toHaveLength(1);
    expect(kinds("const fs = require('node:fs');\ntry { fs.rmSync('/srv/app/tmp'); } catch {}\nreturn;", 'tool.cjs')).toHaveLength(1);
    expect(kinds('export const run = () => () => { try { save(); } catch {} };')).toHaveLength(1);
  });
});

describe('findEmptyCatches: allowed', () => {
  it.each([
    ['try { save(); } catch (err) { console.error(err); }'],
    ['try { save(); } catch (err) { throw new Error("could not save", { cause: err }); }'],
    ['function load() { try { return read(); } catch { return null; } }'],
    ['try { save(); } catch {\n  // The file is already gone, which is what we wanted.\n}'],
    ['try { save(); } catch { /* already closed */ }'],
    ['save().catch(err => toast(err.message));'],
    ['save().catch(() => {\n  // Awaited below, where the failure is thrown.\n});'],
    ['save().catch(() => null);'],
    ['save().catch(report);'],
    ['save().catch();'],
    ['ready.then(() => {});'],
    ['ready.then(start, err => log(err));'],
    ['const noop = () => {};'],
    ['if (ready) {}'],
    ['list.catch;'],
    ['cache.find(() => {});'],
  ])('%s', source => {
    expect(kinds(source)).toEqual([]);
  });

  it('a catch that is only mentioned in a string, a comment or a regular expression', () => {
    expect(kinds('const hint = "try { save(); } catch {}";')).toEqual([]);
    expect(kinds('const hint = `save().catch(() => {})`;')).toEqual([]);
    expect(kinds('// save().catch(() => {});\n/* try {} catch {} */\nsave();')).toEqual([]);
    expect(kinds('const pattern = /catch \\{\\}/;')).toEqual([]);
  });
});

describe('findEmptyCatches: input', () => {
  it('throws a SyntaxError for source it cannot parse', () => {
    expect(() => findEmptyCatches('const = ;', 'broken.js')).toThrow(SyntaxError);
  });
  it('throws on arguments of the wrong type', () => {
    expect(() => findEmptyCatches(undefined, 'order.js')).toThrow(TypeError);
    expect(() => findEmptyCatches('save();', '')).toThrow(TypeError);
  });
});

describe('checkFiles and listSourceFiles', () => {
  it('reports each empty catch as file:line:column and counts the files', () => {
    writeFileSync(path.join(scratch, 'good.js'), 'try { save(); } catch (err) { console.error(err); }\n');
    writeFileSync(path.join(scratch, 'bad.js'), 'save().catch(() => {});\n');
    expect(checkFiles(scratch, ['good.js', 'bad.js'])).toEqual({
      problems: ['bad.js:1:14  empty .catch() rejection handler'],
      checked: 2,
    });
  });
  it('reports a file it cannot read or parse instead of skipping it', () => {
    writeFileSync(path.join(scratch, 'broken.js'), 'const = ;\n');
    const { problems } = checkFiles(scratch, ['broken.js', 'absent.js']);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^broken\.js {2}could not be checked: /);
    expect(problems[1]).toMatch(/^absent\.js {2}could not be checked: /);
  });
  it('throws on arguments of the wrong type', () => {
    expect(() => checkFiles('relative', [])).toThrow(TypeError);
    expect(() => checkFiles(scratch, 'good.js')).toThrow(TypeError);
    expect(() => listSourceFiles('relative')).toThrow(TypeError);
  });
  it('lists the JavaScript files Git tracks, and nothing Git ignores', () => {
    const files = listSourceFiles(ROOT);
    expect(files).toContain('scripts/check-empty-catches.mjs');
    expect(files).toContain('server/index.js');
    expect(files).toContain('client/src/App.jsx');
    expect(files.some(file => file.startsWith('node_modules/'))).toBe(false);
    expect(files.every(file => /\.(js|jsx|mjs|cjs)$/.test(file))).toBe(true);
  });
});

describe('the script, as CI runs it', () => {
  const run = (args = []) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: ROOT });

  it('passes on this repository', () => {
    const result = run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^check-empty-catches: \d+ files, no empty catch\n$/);
  });
  it('fails with the place of each empty catch and what to do about it', () => {
    const file = path.join(scratch, 'swallow.js');
    writeFileSync(file, 'try {\n  save();\n} catch {}\n');
    const result = run([file]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('swallow.js:3:3  empty catch block');
    expect(result.stderr).toContain('1 problem in 1 files');
    expect(result.stderr).toContain('Never swallow errors silently');
  });
  it('is the command CI and package.json run', () => {
    const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    expect(scripts['check:catches']).toBe('node scripts/check-empty-catches.mjs');
    expect(readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')).toContain('npm run check:catches');
  });
});
