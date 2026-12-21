/**
 * Files Git ignores that exist only in a task's copy need the owner's decision before closing.
 */

/** What refuses a close before the owner is asked: every reason but the ignored files, which the dialog lists. */
export const closeRefusals = landing => landing.blockers.close.filter(blocker => blocker.code !== 'ignored_files');

/** The listed files by name, and how many more there are. */
export function namedIgnored(landing) {
  const more = landing.ignoredAtRiskCount - landing.ignoredAtRisk.length;
  return `${landing.ignoredAtRisk.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Report the retained folders using their actual locations from the close response. */
export const retainedFilesMessage = result => `Task files kept at: ${result.retainedWorktreePaths.join(', ')}`;
