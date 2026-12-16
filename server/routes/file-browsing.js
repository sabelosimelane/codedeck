import { sendProblem } from './file-problem.js';
import os from 'node:os';
import path from 'node:path';
import { readDirEntries, readTree } from '../file-tree.js';
import { readFilePreview } from '../file-preview.js';
import { isTransportFailure } from '../command-runner.js';
import { findHostByName } from '../host-service.js';
import { parseCollectionQuery, paginate } from './collection-query.js';

function invalid(field, message) {
  return Object.assign(new Error(message), { field });
}

function listOptions({ page, size, sort, type, filter }) {
  if (filter !== undefined && typeof filter !== 'string') throw invalid('filter', 'Expected text');
  if (type !== undefined && !['dir', 'file'].includes(type)) throw invalid('type', 'Expected dir or file');
  // Unversioned desktop clients consume entries or a tree array directly.
  const paged = [page, size, sort, type].some(value => value !== undefined);
  const options = paged && parseCollectionQuery({ page, size, sort }, {
    sortFields: ['name', 'type'], defaultSort: 'type,asc',
  }, invalid);
  return records => {
    const selected = records.filter(row => (!type || row.type === type)
      && (!filter || row.name.toLowerCase().includes(filter.toLowerCase())));
    return paged ? paginate(selected, options, 'path') : selected;
  };
}

async function browse(runner, dir, select) {
  if (dir === undefined) {
    if (runner.kind === 'local') dir = os.homedir();
    else {
      const { stdout } = await runner.run('pwd');
      if (typeof stdout !== 'string' || !stdout.startsWith('/') || stdout.includes('\0')) {
        throw new Error('Invalid remote working directory');
      }
      dir = stdout.replace(/\n$/, '');
    }
  }
  if (runner.kind !== 'local') {
    try {
      await runner.run('test', ['-d', dir]);
    } catch (err) {
      if (err.code === 1) throw invalid('path', 'path does not exist or not a directory');
      throw err;
    }
  }
  const rows = (await readDirEntries(runner, dir))
    .filter(entry => !entry.name.startsWith('.'))
    .map(({ name, isDirectory }) => ({ name, type: isDirectory ? 'dir' : 'file', path: path.join(dir, name) }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  const result = select(rows);
  return {
    current: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir),
    ...(Array.isArray(result) ? { entries: result } : result),
  };
}

export function registerFileBrowsing(app, { loadHosts, createRunner }) {
  function register(route, field, read) {
    app.get(route, async (req, res) => {
      const { host: name = 'local' } = req.query;
      const input = req.query[field];
      const target = field === 'path' && name === 'local' && input === '' ? undefined : input;
      const errors = [];
      if (typeof name !== 'string' || !name.trim()) errors.push({ field: 'host', message: 'Expected host name' });
      if ((field !== 'path' || target !== undefined)
          && (typeof target !== 'string' || !target || target.startsWith('-') || target.includes('\0'))) {
        errors.push({ field, message: 'Invalid path' });
      }
      if (errors.length) return sendProblem(req, res, 400, 'Invalid request', { errors });
      const host = name === 'local' ? null : findHostByName(loadHosts(), name);
      if (name !== 'local' && !host) return sendProblem(req, res, 404, 'unknown host');
      try {
        const select = field === 'filePath' ? undefined : listOptions(req.query);
        res.json(await read(createRunner(host), target, select));
      } catch (error) {
        const missingLocalPreview = !host && field === 'filePath' && error.code === 'ENOENT';
        if (missingLocalPreview || (host && isTransportFailure(error))) {
          return sendProblem(req, res, 503, 'host unreachable', { host: name, detail: 'Host unavailable' });
        }
        if (error.field || error.message === 'not a file' || (!host && ['ENOENT', 'ENOTDIR'].includes(error.code))) {
          return sendProblem(req, res, 400, 'invalid path or query', {
            errors: [{ field: error.field ?? field, message: error.field ? error.message : 'Invalid path' }],
          });
        }
        return sendProblem(req, res, 500, 'File request failed');
      }
    });
  }

  register('/api/browse', 'path', browse);
  register('/api/files', 'root', async (runner, root, select) => select(await readTree(runner, root)));
  register('/api/file-preview', 'filePath', async (runner, filePath) => ({
    ...await readFilePreview(runner, filePath),
    path: filePath, name: path.basename(filePath), extension: path.extname(filePath),
  }));
}
