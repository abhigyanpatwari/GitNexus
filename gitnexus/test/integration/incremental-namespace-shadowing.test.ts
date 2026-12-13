import { registerIncrementalCases, type ShadowCase } from '../helpers/incremental-resolution.js';
import { describe, expect, it, vi } from 'vitest';
import { closeLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
const CASES: ShadowCase[] = [
  {
    language: 'Kotlin',
    files: {
      'Client.kt': 'package app\nimport lib.*\nclass Client { fun run() { Helper.doIt() } }\n',
      'AppHelper.kt': 'package app\nobject Helper { fun doIt() {} }\n',
      'LibHelper.kt': 'package lib\nobject Helper { fun doIt() {} }\n',
    },
    shadowFile: 'AppHelper.kt',
    shadowWithoutMethod: 'package app\nobject Helper { fun other() {} }\n',
    caller: 'Method:Client.kt:Client.run#0',
    shadowTarget: 'Method:AppHelper.kt:Helper.doIt#0',
    importedTarget: 'Method:LibHelper.kt:Helper.doIt#0',
  },
];

describe('incremental analyze re-binds unchanged callers when a same-namespace type changes', () => {
  it.each(CASES)(
    '$language: deleting and re-adding the shadowing type matches a cold rebuild',
    registerIncrementalCases({
      runFullAnalysis,
      closeLbug,
      expect,
      stubEnv: vi.stubEnv,
      restoreEnv: vi.unstubAllEnvs,
    }),
    180_000,
  );
});
