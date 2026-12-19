import { closeLbug } from '../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../dist/core/run-analyze.js';
import {
  registerIncrementalCases,
  type ConfigCase,
} from '../../../test/helpers/incremental-resolution.js';
import { describe, expect, it, restoreEnv, stubEnv } from './fixtures.js';

/** Check the published graph before and after a config-only edit against an independent index. */
export function checkConfigChanges(cases: ConfigCase[]) {
  describe('incremental resolution after configuration changes', () => {
    it.each(cases)(
      '$name matches a cold rebuild',
      registerIncrementalCases({ runFullAnalysis, closeLbug, expect, restoreEnv, stubEnv }),
      180_000,
    );
  });
}
