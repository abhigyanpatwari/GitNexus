import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

const tempDirs = createTempDirPool('gnx-dart-ranges-');

it.skipIf(!isLanguageAvailable(SupportedLanguages.Dart))(
  'indexes Dart function and method bodies without extending bodyless declarations',
  async () => {
    const repo = tempDirs.dir();
    writeFileSync(
      path.join(repo, 'sample.dart'),
      `external int outside();
int top() /* before body */ {
  int local() =>
    42;
  return local();
}
abstract class Counter {
  int absent();
  int next() // before body
    =>
      4;
}
extension More on int {
  int twice() {
    return this * 2;
  }
}
`,
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    expect(
      graph.nodes
        .filter(({ label }) => label === 'Function' || label === 'Method')
        .map(({ properties: { name, startLine, endLine } }) => ({ name, startLine, endLine }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: 'absent', startLine: 7, endLine: 7 },
      { name: 'local', startLine: 2, endLine: 3 },
      { name: 'next', startLine: 8, endLine: 10 },
      { name: 'outside', startLine: 0, endLine: 0 },
      { name: 'top', startLine: 1, endLine: 5 },
      { name: 'twice', startLine: 13, endLine: 15 },
    ]);
  },
);
