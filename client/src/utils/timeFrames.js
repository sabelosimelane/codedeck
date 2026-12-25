export const TIME_FRAMES = Object.freeze([
  { id: 'recent', label: 'Latest 10 runs' },
  { id: 'day', label: '24 hours' },
  { id: 'week', label: '7 days' },
  { id: 'month', label: '30 days' },
  { id: 'quarter', label: '90 days' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Custom' },
]);

const localDate = (value, field) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new TypeError('Invalid ' + field);
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
    throw new TypeError('Invalid ' + field);
  return date;
};

export function customProblem({ from, to }) {
  // A year typed by hand passes through 0002, 0020 and 0202 on its way to 2026.
  if (!from || !to || from < '1970-01-01') return 'Choose both dates.';
  if (from > to) return 'The first date must not be after the last.';
  return null;
}

export function periodOf({ id, from, to }, now = new Date()) {
  if (id === 'recent') return null;
  const days = { day: 1, week: 7, month: 30, quarter: 90 }[id];
  if (days) {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('Invalid now');
    return { from: new Date(now.getTime() - days * 86400000).toISOString(), to: null };
  }
  if (id === 'all') return { from: '1970-01-01T00:00:00.000Z', to: null };
  if (id === 'custom') {
    const start = localDate(from, 'from');
    const end = localDate(to, 'to');
    if (start > end) throw new TypeError('Invalid to');
    end.setDate(end.getDate() + 1);
    return { from: start.toISOString(), to: end.toISOString() };
  }
  throw new TypeError('Invalid id');
}
