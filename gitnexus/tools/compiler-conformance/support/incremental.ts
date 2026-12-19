import { closeLbug } from '../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../dist/core/run-analyze.js';
import { registerIncrementalCases } from '../../../test/helpers/incremental-resolution.js';
import { expect, restoreEnv, stubEnv } from './fixtures.js';

export type { ConfigCase } from '../../../test/helpers/incremental-resolution.js';

export const checkConfigChanges = registerIncrementalCases({
  runFullAnalysis,
  closeLbug,
  expect,
  restoreEnv,
  stubEnv,
});
