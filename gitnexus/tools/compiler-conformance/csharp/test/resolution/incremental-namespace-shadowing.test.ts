import {
  registerIncrementalCases,
  type ShadowCase,
} from '../../../../../test/helpers/incremental-resolution.js';
import { stubEnv, restoreEnv } from '../../../support/fixtures.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
const CASES: ShadowCase[] = [
  {
    language: 'C#',
    files: {
      'Client.cs':
        'using Lib;\nnamespace App { public class Client { public void Run() { Helper.Do(); } } }\n',
      'AppHelper.cs':
        'namespace App { public static class Helper { public static void Do() { } } }\n',
      'LibHelper.cs':
        'namespace Lib { public static class Helper { public static void Do() { } } }\n',
    },
    shadowFile: 'AppHelper.cs',
    shadowWithoutMethod:
      'namespace App { public static class Helper { public static void Other() { } } }\n',
    caller: 'Method:Client.cs:Client.Run#0',
    shadowTarget: 'Method:AppHelper.cs:Helper.Do#0',
    importedTarget: 'Method:LibHelper.cs:Helper.Do#0',
  },
];

describe('incremental analyze re-binds unchanged callers when a same-namespace type changes', () => {
  it.each(CASES)(
    '$language: deleting and re-adding the shadowing type matches a cold rebuild',
    registerIncrementalCases({ runFullAnalysis, closeLbug, expect, stubEnv, restoreEnv }),
    180_000,
  );
});
