import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { it } from 'node:test';

it('skips every extension suite when the C# parser is unavailable', () => {
  // Isolate the simulated missing grammar from the real conformance run. Its
  // reporter rejects skipped tests, including any skipped in the real suite.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--experimental-test-module-mocks',
      '--test-reporter=tap',
      '--input-type=module',
      '--eval',
      `import { mock } from 'node:test';
       const parser = await import(process.argv[1]);
       mock.module(process.argv[1], { namedExports: { ...parser, isLanguageAvailable: () => false } });
       await import(process.argv[2]);`,
      new URL('../../../../../dist/core/tree-sitter/parser-loader.js', import.meta.url).href,
      new URL('./csharp-extension-methods.test.ts', import.meta.url).href,
    ],
    { encoding: 'utf8', env },
  );
  const suites = output.match(/^ok \d+ - .+$/gm) ?? [];
  assert.ok(suites.length > 0, output);
  for (const line of suites) assert.match(line, /# SKIP$/);
  assert.match(output, /^# tests 0$/m);
});
