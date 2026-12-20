export const performanceLevels = {
  action: 'Action needed',
  watch: 'Watch',
  deferred: 'Completed with deferred verification',
  learning: 'Learning',
  stable: 'Stable',
};

// Category values have already been validated against the performance contract.
export const categoryLabel = (value) => value[0].toUpperCase() + value.slice(1);
