import * as matrixApi from '../../../support/fixtures.js';
import { registerReceiverAllocations } from '../../../../../test/helpers/value-refs.js';

const { it } = matrixApi;
registerReceiverAllocations({ ...matrixApi, register: ({ title, run }) => it(title, run) }, 'js');
