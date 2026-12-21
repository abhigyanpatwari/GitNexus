import { closeLbug } from '../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../dist/core/run-analyze.js';
import {
  registerIncrementalCases,
  type ConfigCase,
} from '../../../test/helpers/incremental-resolution.js';
import { expect, restoreEnv, stubEnv } from './fixtures.js';

export type { ConfigCase } from '../../../test/helpers/incremental-resolution.js';

/** Exercise the same edit with and without a commit or source-hash change. */
export function withIgnoredConfig(test: ConfigCase): ConfigCase[] {
  const ignored = Object.keys(test.edit)
    .map((file) => '/' + file)
    .join('\n');
  const rules = test.files['.gitignore'] ?? '.gitnexus/';
  return [
    test,
    {
      ...test,
      name: test.name + ' (ignored, unchanged HEAD)',
      files: { ...test.files, '.gitignore': rules + '\n' + ignored + '\n' },
      sameHead: true,
    },
  ];
}

export const checkConfigChanges = registerIncrementalCases({
  runFullAnalysis,
  closeLbug,
  expect,
  restoreEnv,
  stubEnv,
});
