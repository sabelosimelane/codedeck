import { resolve } from 'node:path';
import { faults } from './workflow-faults.mjs';
import crew from '../crew/vitest.config.js';
import server from '../server/vitest.config.js';

const fault = faults.find(item => item.id === process.env.WORKFLOW_FAULT);
if (!fault) throw new Error('Expected one known workflow fault');
const workspace = fault.source.split('/')[0];
if (resolve('../' + workspace) !== process.cwd()) throw new Error('Wrong workspace for ' + fault.id);
const target = resolve('..', fault.source);

export default {
  ...(workspace === 'crew' ? crew : server),
  plugins: [{
    name: 'workflow-fault',
    enforce: 'pre',
    transform(source, id) {
      if (id !== target) return;
      if (source.split(fault.before).length !== 2) throw new Error('Expected one target for ' + fault.id);
      return source.replace(fault.before, fault.after);
    },
  }],
};
