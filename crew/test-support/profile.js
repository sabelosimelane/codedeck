// A profile with invented member names, for tests.
export const profile = (more = {}) => ({
  staffing: 'fixed',
  members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
  reporter: 'builder',
  skipPermissions: true,
  limits: { active: 2, total: 3, minutes: 60, turnMinutes: 45, turnsPerPiece: 8, tokens: null },
  ...more,
});
