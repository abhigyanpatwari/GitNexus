import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { CLI_SPAWN_PREFIX, cliAnalysisEnv } from '../helpers/cli-entry.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';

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

it.skipIf(!isLanguageAvailable(SupportedLanguages.Dart))(
  'preserves signature lines and calls when a body ends on a shared line',
  async () => {
    const repo = tempDirs.dir();
    writeFileSync(
      path.join(repo, 'signature.dart'),
      `int plus(
  int x) => x + 1; int right() => 8;
void main() => print([plus(5), right()]);
`,
    );
    writeFileSync(
      path.join(repo, 'calls.dart'),
      `int bound() => 6;
int first() =>
  bound(); int next() => 1;
void main() => print([first(), next()]);
`,
    );
    const { graph } = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    const plus = graph.nodes.find(({ properties }) => properties.name === 'plus');
    expect(plus?.properties).toMatchObject({ startLine: 0, endLine: 1 });
    expect([...graph.iterRelationshipsByType('CALLS')]).toContainEqual(
      expect.objectContaining({
        sourceId: 'Function:calls.dart:first',
        targetId: 'Function:calls.dart:bound',
      }),
    );
  },
);

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Dart))('adjacent Dart callables', () => {
  const source = `import 'fallback.dart';
int survivor() {
  return 7;
}
int removed() => 9;
int first() {
  return '🐈'.isEmpty ? 0 : 21;
} /* between */ int next() => 22;
void main() => print([removed(), extra(), first(), next()]);
`;
  let repo: string;
  let file: string;
  let env: NodeJS.ProcessEnv;

  const cli = (...args: string[]) =>
    execFileSync(process.execPath, [...CLI_SPAWN_PREFIX, ...args], {
      cwd: repo,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  beforeAll(() => {
    repo = tempDirs.dir();
    file = path.join(repo, 'app.dart');
    env = cliAnalysisEnv({
      GITNEXUS_HOME: tempDirs.dir(),
      GITNEXUS_STORAGE_PATH: tempDirs.dir(),
      GITNEXUS_SHARED_STORE: 'off',
      GITNEXUS_LANG: 'en',
    });
    writeFileSync(file, source);
    writeFileSync(path.join(repo, 'fallback.dart'), 'int removed() => 4;\nint extra() => 1;\n');
    initGitRepo(repo);
    commitAll(repo, 'baseline');
    cli('analyze', '.', '--index-only', '--skip-fts', '--workers', '1', '--memory-budget', '512');
  }, 120_000);

  it('attributes a deletion to the indexed declaration that was removed', () => {
    writeFileSync(file, source.replace('int removed() => 9;\n', ''));
    const changes = cli('detect-changes', '--scope', 'unstaged', '--repo', '.');
    expect(changes).toContain('1 symbols');
    expect(changes).toContain('Function removed');
  });

  it('attributes an edit on the shared line only to the following declaration', () => {
    writeFileSync(file, source.replace('next() => 22', 'next() => 23'));
    const changes = cli('detect-changes', '--scope', 'unstaged', '--repo', '.');
    expect(changes).toContain('1 symbols');
    expect(changes).toContain('Function next');
  });

  it('retains the full first body up to its closing brace', () => {
    const { symbol } = JSON.parse(cli('context', 'first', '--content', '--repo', '.'));
    expect(symbol.content).toBe("int first() {   return '🐈'.isEmpty ? 0 : 21; }");
  });
});
