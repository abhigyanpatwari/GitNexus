import {
  registerIncrementalCases,
  type ConfigCase,
} from '../../../../../test/helpers/incremental-resolution.js';
import { describe, it, expect, stubEnv, restoreEnv } from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
const CASES: ConfigCase[] = [
  {
    name: 'composer PSR-4 map',
    files: {
      'composer.json': '{"autoload":{"psr-4":{"Lib\\\\":"libA/"}}}\n',
      'libA/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 1; } }\n',
      'libB/Helper.php':
        '<?php\nnamespace Lib;\nclass Helper { public static function go() { return 2; } }\n',
      'app/Client.php':
        '<?php\nnamespace App;\nuse Lib\\Helper;\n' +
        'class Client { public function run() { return Helper::go(); } }\n',
    },
    edit: { 'composer.json': '{"autoload":{"psr-4":{"Lib\\\\":"libB/"}}}\n' },
    caller: 'Method:app/Client.php:Client.run#0',
    before: ['Method:libA/Helper.php:Helper.go#0'],
    after: ['Method:libB/Helper.php:Helper.go#0'],
  },
];
describe('incremental analyze re-resolves unchanged files when build configuration changes', () => {
  it.each(CASES)(
    '$name: a config-only commit matches a cold rebuild',
    registerIncrementalCases({
      runFullAnalysis,
      closeLbug,
      expect,
      stubEnv,
      restoreEnv,
    }),
    180_000,
  );
});
