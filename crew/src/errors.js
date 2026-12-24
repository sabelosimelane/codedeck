/** A refusal that lists everything it found, so that the owner can fix it all at once. */
export class ProblemsError extends Error {
  constructor(heading, problems) {
    if (typeof heading !== 'string' || heading === '') throw new TypeError('ProblemsError: heading must be text');
    if (!Array.isArray(problems) || problems.length === 0 || problems.some(p => typeof p !== 'string' || p === '')) {
      throw new TypeError('ProblemsError: problems must be a list of texts');
    }
    super(`${heading}:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
    this.name = 'ProblemsError';
    this.problems = problems;
  }
}
