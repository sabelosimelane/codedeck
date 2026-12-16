function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid editor ' + field);
}

function editorFailure(problem) {
  for (const field of ['detail', 'message', 'error']) {
    if (problem && Object.hasOwn(problem, field)) requireText(problem[field], 'error field ' + field);
  }
  const detail = problem?.detail ?? problem?.message ?? problem?.error;
  if (!detail) throw new Error('Missing editor error detail');
  return detail;
}

export async function openEditor(filePath, host = 'local', showToast) {
  try {
    requireText(filePath, 'filePath');
    requireText(host, 'host');
    const response = await fetch('/api/open-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath, host }),
    });
    if (!response.ok) throw new Error(editorFailure(await response.json()));
  } catch (error) {
    showToast({ type: 'error', message: error.message });
  }
}
