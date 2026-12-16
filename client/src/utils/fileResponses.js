function requireField(valid, field) {
  if (!valid) throw new Error(`Invalid ${field}`);
}

export function validateEntries(entries, recursive = true, field = 'entries') {
  requireField(Array.isArray(entries), field);
  entries.forEach((entry, index) => {
    const id = `${field}[${index}]`;
    requireField(entry && typeof entry === 'object' && !Array.isArray(entry), id);
    const { name, path, type, children } = entry;
    requireField(typeof name === 'string' && name && name !== '.' && name !== '..' && !/[\0/]/.test(name), id + '.name');
    requireField(typeof path === 'string' && !path.includes('\0') && path.split('/').pop() === name, id + '.path');
    requireField(type === 'file' || type === 'dir', id + '.type');
    if (recursive && type === 'dir') validateEntries(children, true, id + '.children');
    else requireField(children === undefined, id + '.children');
  });
  return entries;
}

export function validatePreview(data, filePath) {
  requireField(data && typeof data === 'object' && !Array.isArray(data), 'preview');
  const { path, name, extension, kind, format, size, truncated, content } = data;
  requireField(typeof path === 'string' && path && path === filePath && !path.includes('\0'), 'preview.path');
  requireField(name && name === path.split('/').pop(), 'preview.name');
  const dot = name.lastIndexOf('.');
  requireField(extension === (dot > 0 ? name.slice(dot) : ''), 'preview.extension');
  requireField(kind === 'text' || kind === 'binary', 'preview.kind');
  requireField(kind === 'binary' ? format === 'binary' : ['text', 'markdown', 'mermaid'].includes(format), 'preview.format');
  requireField(kind === 'binary' ? content === null : typeof content === 'string', 'preview.content');
  requireField(Number.isSafeInteger(size) && size >= 0, 'preview.size');
  requireField(typeof truncated === 'boolean', 'preview.truncated');
  return { path, name, extension, kind, format, size, truncated, content };
}

export async function readFileResponse(response) {
  const data = await response.json().catch(() => { throw new Error('Invalid file response JSON'); });
  if (!response.ok) {
    requireField(typeof data?.error === 'string' && data.error.trim(), 'file response error');
    throw new Error(data.error);
  }
  return data;
}
