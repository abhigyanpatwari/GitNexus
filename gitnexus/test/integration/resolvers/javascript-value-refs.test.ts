import { matrixApi } from './helpers.js';
import { registerReceiverAllocations } from '../../helpers/value-refs.js';

const { it } = matrixApi;
registerReceiverAllocations({ ...matrixApi, register: ({ title, run }) => it(title, run) }, 'js');
