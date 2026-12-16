import express from 'express';
import multer from 'multer';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn as spawnProcess } from 'node:child_process';
import { once } from 'node:events';
import { resolveEditorCommand } from '../editor-command.js';
import { findHostByName, HOST_NAME_MAX_LENGTH, validateHostInput } from '../host-service.js';
import { sendProblem } from './file-problem.js';

const DROP_DIR = '/tmp/codedeck-drops';
const MAX_BYTES = 20 * 1024 * 1024;

export function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function fileStorage(directory) {
  let lastStamp = 0;
  return multer.diskStorage({
    destination(_req, _file, done) {
      fs.mkdir(directory, { recursive: true }).then(() => done(null, directory), done);
    },
    filename(_req, file, done) {
      // Two simultaneous drops can share both a name and a millisecond.
      lastStamp = Math.max(Date.now(), lastStamp + 1);
      done(null, lastStamp + '-' + sanitizeFilename(file.originalname));
    },
  });
}

function destination(loadHosts, opening) {
  return (req, res, next) => {
    const { host = 'local', filePath } = req.body ?? {};
    const errors = [];
    if (typeof host !== 'string' || !host || host.trim() !== host || host.length > HOST_NAME_MAX_LENGTH) {
      errors.push({ field: 'host', message: 'Expected a host name of 1–64 characters' });
    }
    if (opening && (typeof filePath !== 'string' || !filePath.trim() || filePath.startsWith('-')
      || filePath.includes('\0') || (host === 'local' && !existsSync(filePath)))) {
      errors.push({ field: 'filePath', message: 'Invalid file path' });
    }
    if (!opening && !req.file) errors.push({ field: 'file', message: 'No file provided' });
    if (errors.length) return sendProblem(req, res, 400, errors[0].message, { errors });
    if (host !== 'local') {
      const record = findHostByName(loadHosts(), host);
      if (!record) return sendProblem(req, res, 404, 'unknown host');
      const checked = validateHostInput(record);
      if (checked.error) return sendProblem(req, res, 500, 'Invalid stored host configuration', { detail: checked.error });
      res.locals.remote = checked.data;
    }
    next();
  };
}

async function launch(spawn, command, filePath, remote) {
  const [executable, ...args] = command;
  const child = spawn(executable, [...args, filePath], { detached: true, stdio: 'ignore' });
  // Custom local editors may be long-running GUI processes. The remote
  // command is the VS Code CLI, which reports launch failures on exit.
  const started = once(child, remote ? 'exit' : 'spawn');
  child.unref();
  const [code] = await started;
  if (remote && code !== 0) {
    throw Object.assign(new Error('Remote editor failed'), { exitCode: code });
  }
}

function launchDetail(error) {
  if (error.code === 'ENOENT') return 'Editor executable not found. Check that it is on PATH.';
  if (error.code === 'EACCES') return 'Permission denied when launching the editor.';
  if (Number.isInteger(error.exitCode)) return 'VS Code Remote-SSH launch failed with exit code ' + error.exitCode;
  return 'Could not start the editor. Check the editor configuration.';
}

export function createFileActions({ loadHosts, createRunner, editorCommand, spawn = spawnProcess, uploadDir = DROP_DIR }) {
  const router = express.Router();
  const upload = multer({ storage: fileStorage(uploadDir), limits: { fileSize: MAX_BYTES } });
  router.post('/api/upload', upload.single('file'), destination(loadHosts, false), async (req, res) => {
    const remote = res.locals.remote;
    if (!remote) return res.status(201).json({ path: req.file.path });
    const remotePath = path.posix.join(DROP_DIR, req.file.filename);
    const runner = createRunner(remote);
    let detail = 'Could not create the remote upload directory.';
    try {
      await runner.run('mkdir', ['-p', DROP_DIR]);
      detail = 'Could not copy the file to the remote host.';
      await runner.copyTo(req.file.path, remotePath);
    } catch {
      return sendProblem(req, res, 502, 'upload to host failed', { detail, host: req.body.host });
    }
    res.status(201).json({ path: remotePath, host: req.body.host });
  });

  const editors = ['/api/open-file', '/api/open', '/api/open-vscode'];
  router.post(editors, express.json(), destination(loadHosts, true), async (req, res) => {
    const remote = res.locals.remote;
    const command = remote
      ? ['code', '--remote', 'ssh-remote+' + remote.sshTarget]
      : resolveEditorCommand(req.path === '/api/open-vscode' ? 'code -r' : editorCommand());
    try {
      await launch(spawn, command, req.body.filePath, remote);
    } catch (error) {
      const detail = launchDetail(error);
      return sendProblem(req, res, 500, detail, { detail });
    }
    res.json({ ok: true });
  });

  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === 'LIMIT_FILE_SIZE') return sendProblem(req, res, 413, 'File too large (max 20MB)');
    if (error.type === 'entity.too.large') return sendProblem(req, res, 413, 'Editor request too large');
    const malformedUpload = error instanceof multer.MulterError ||
      ['Multipart: Boundary not found', 'Unexpected end of form', 'Malformed part header'].includes(error.message);
    if (malformedUpload || error.type === 'entity.parse.failed') {
      const field = malformedUpload ? 'file' : 'body';
      return sendProblem(req, res, 400, 'Invalid request', { errors: [{ field, message: 'Malformed input' }] });
    }
    return sendProblem(req, res, 500, 'File operation failed');
  });
  return router;
}
