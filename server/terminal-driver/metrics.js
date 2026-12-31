// Process-local counters of the terminal driver. Labels are fixed; no identifier is ever one.
const LABELS = Object.freeze({
  driver_circuit_transitions_total: ['open', 'halfOpen', 'close'],
  driver_decisions_total: ['success', 'failure', 'rejected'],
  driver_chat_circuit_transitions_total: ['open', 'halfOpen', 'close'],
  driver_chat_answers_total: ['success', 'failure', 'rejected'],
});

export function createDriverMetrics() {
  const counters = Object.fromEntries(Object.entries(LABELS).map(([name, labels]) => [name, Object.fromEntries(labels.map(label => [label, 0]))]));
  const count = (name, label) => {
    if (!LABELS[name].includes(label)) throw new Error(`terminal driver metric ${name}: unknown label`);
    counters[name][label] += 1;
  };
  return {
    circuitTransition: state => count('driver_circuit_transitions_total', state),
    decision: outcome => count('driver_decisions_total', outcome),
    chatCircuitTransition: state => count('driver_chat_circuit_transitions_total', state),
    chatAnswer: outcome => count('driver_chat_answers_total', outcome),
    snapshot: () => structuredClone(counters),
  };
}
