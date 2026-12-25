/**
 * The models each CLI offers on this machine (Spec §5.3), for the owner to choose from. A list is a
 * help and no rule: a profile may name a model that is on none of them.
 */
import { adapterOf, PROVIDERS } from './adapters/index.js';
import { MODEL } from './profiles.js';

/** One entry for each provider. `problem` says why there is no list; one CLI's trouble is not the others'. */
export const offeredModels = () => Promise.all(PROVIDERS.map(async (id) => {
  try {
    // A name that no profile may hold cannot be chosen.
    const models = (await adapterOf(id).models()).filter(name => MODEL.test(name));
    if (models.length === 0) throw new Error(`${adapterOf(id).command} offers no model`);
    return { id, models, problem: null };
  } catch (error) {
    return { id, models: [], problem: error.message };
  }
}));
