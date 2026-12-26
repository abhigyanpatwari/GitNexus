import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { compareReports } from '../../compare.mjs';
import { readGoSnapshot } from '../check.mjs';
import { goCallReport, runGoOracle } from '../go-report.mjs';

// GitNexus gives a function literal bound to a local variable its own Function
// node, which go/types does not declare. So this project is not a fixture of the
// full comparison; only its calls are compared with the compiler.
const FILES = {
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
  // First by name: its locals used to come before the package's own functions.
  'a_locals.go': `package app

func localNames() {
	helper := func() int { return 1 }
	var limit = func() int { return 2 }
	max := func(a, b int) int { return a }
	handler := func() int { return 3 }
	Exported := func() int { return 8 }
	Hook := func() int { return 9 }
	_, _, _, _, _, _ = helper, limit, max, handler, Exported, Hook
}

func Exported() int { return 10 }

var Hook func() int

func shadowed() int {
	shadowed := func() int { return 4 }
	_ = shadowed
	return 5
}
`,
  'callers.go': `package app

var handler func() int

func callHelper() int { return helper() }

func callLimit() int { return limit() }

func callShadowed() int { return shadowed() }

func callBuiltin() int { return max(3, 4) }

func callVariable() int { return handler() }

var later func() int

func callBeforeLocal() int {
	result := later()
	later := func() int { return 11 }
	_ = later
	return result
}
`,
  'helpers.go': `package app

func helper() int { return 6 }

func limit() int { return 7 }
`,
  'dot/dot.go': `package dot

import . "example.com/app"

func callExported() int { return Exported() }

func callHook() int { return Hook() }
`,
};

it('resolves calls past names that another function of the package declares', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'go-function-local-names-'));
  try {
    for (const [file, source] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source);
    }
    const oracle = runGoOracle(root, { includeTests: true });
    assert.deepEqual(oracle.diagnostics, []);
    const expected = goCallReport(oracle);
    assert.deepEqual(expected.edges.map(({ to }: { to: string }) => to).sort(), [
      'a_locals.go#13:0',
      'a_locals.go#17:0',
      'helpers.go#3:0',
      'helpers.go#5:0',
    ]);
    compareReports(expected, (await readGoSnapshot(root)).callReport);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
