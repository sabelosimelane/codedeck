import { z } from 'zod';

// The consumer owns these schemas. Neither is inferred from the producer or its mock.
const consumers = {
  '1.0': z.strictObject({ actions: z.array(z.string()) }),
  '2.0': z.strictObject({ actions: z.array(z.string()), report: z.string().optional() }),
};

export function receive(version, wire) {
  const result = consumers[version].safeParse(JSON.parse(wire));
  if (!result.success) return { accepted: false, display: 'rejected' };
  const { actions, report } = result.data;
  return { accepted: true, display: [...actions, ...(report ? [report] : [])].join(' / ') };
}
