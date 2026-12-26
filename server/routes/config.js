import { randomUUID } from 'node:crypto';
import express from 'express';
import { isReservedConfigKey } from '../prompt-suggestions/reserved-config.js';

const CONFIG_PATH = '/api/config';
const KEY_PATH = `${CONFIG_PATH}/:key`;

function protectReservedKey(req, res, next) {
  if (!isReservedConfigKey(req.params.key)) return next();

  const traceId = randomUUID();
  const timestamp = new Date().toISOString();
  const status = 403;
  const title = 'Forbidden';
  const message = 'Reserved configuration is unavailable through this endpoint.';
  console.warn('config.request_refused', { method: req.method, route: KEY_PATH, status, traceId, timestamp });
  return res.status(status).set('X-Trace-Id', traceId).set('Cache-Control', 'no-store')
    .type('application/problem+json').json({
      type: 'about:blank', title, status, error: title, message, detail: message,
      path: req.path, traceId, timestamp,
    });
}

export function createConfigRouter({ db }) {
  const router = express.Router();
  const read = db.prepare('SELECT value FROM configs WHERE key = ?');
  const write = db.prepare('INSERT INTO configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const remove = db.prepare('DELETE FROM configs WHERE key = ?');
  const list = db.prepare('SELECT key, value FROM configs');
  const json = express.json();

  router.get(KEY_PATH, protectReservedKey, json, (req, res) => {
    const key = req.params.key;
    const row = read.get(key);
    const value = row ? JSON.parse(row.value) : null;
    if (value === null) return res.status(404).json({ error: 'key not found' });
    res.json({ key, value });
  });

  router.put(KEY_PATH, protectReservedKey, json, (req, res) => {
    const { value } = req.body;
    if (value === undefined) return res.status(400).json({ error: 'value required' });
    const key = req.params.key;
    write.run(key, JSON.stringify(value));
    res.json({ key, value });
  });

  router.delete(KEY_PATH, protectReservedKey, json, (req, res) => {
    remove.run(req.params.key);
    res.json({ ok: true });
  });

  router.get(CONFIG_PATH, json, (_req, res) => {
    // Released clients read this config map as a single object.
    const result = {};
    for (const row of list.all()) {
      if (isReservedConfigKey(row.key)) continue;
      result[row.key] = JSON.parse(row.value);
    }
    res.json(result);
  });

  return router;
}
