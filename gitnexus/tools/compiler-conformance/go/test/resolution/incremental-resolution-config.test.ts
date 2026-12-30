import {
  registerIncrementalCases,
  type ConfigCase,
} from '../../../../../test/helpers/incremental-resolution.js';
import { stubEnv, restoreEnv } from '../../../support/fixtures.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
const CASES: ConfigCase[] = [
  {
    name: 'go.mod module path',
    files: {
      'go.mod': 'module example.com/a\n\ngo 1.21\n',
      'util/util.go': 'package util\n\nfunc Work() int { return 1 }\n',
      'cmd/main.go':
        'package main\n\nimport "example.com/b/util"\n\nfunc Run() int { return util.Work() }\n',
    },
    edit: { 'go.mod': 'module example.com/b\n\ngo 1.21\n' },
    caller: 'Function:cmd/main.go:Run',
    before: [],
    after: ['Function:util/util.go:Work'],
  },
  {
    name: 'go.work added',
    files: {
      'lib/go.mod': 'module example.com/lib\n\ngo 1.21\n',
      'lib/util.go': 'package lib\n\nfunc Work() int { return 1 }\n',
      'app/go.mod': 'module example.com/app\n\ngo 1.21\n',
      'app/main.go':
        'package main\n\nimport "example.com/lib"\n\nfunc Run() int { return lib.Work() }\n',
    },
    edit: { 'go.work': 'go 1.21\n\nuse (\n\t./lib\n\t./app\n)\n' },
    caller: 'Function:app/main.go:Run',
    before: [],
    after: ['Function:lib/util.go:Work'],
  },
];
describe('incremental analyze re-resolves unchanged files when build configuration changes', () => {
  it.each(CASES)(
    '$name: a config-only commit matches a cold rebuild',
    registerIncrementalCases({ runFullAnalysis, closeLbug, expect, stubEnv, restoreEnv }),
    180_000,
  );
});
