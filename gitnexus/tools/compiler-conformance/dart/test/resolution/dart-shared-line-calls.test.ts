import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanupTempDirSync,
  expect,
  it,
  runPipelineFromRepo,
  writeFixtureRepo,
} from '../../../support/fixtures.js';

it('preserves signature lines and calls when a body ends on a shared line', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gnx-dart-ranges-'));
  try {
    writeFixtureRepo(repo, {
      'signature.dart': `int plus(
  int x) => x + 1; int right() => 8;
void main() => print([plus(5), right()]);
`,
      'calls.dart': `int bound() => 6;
int first() =>
  bound(); int next() => 1;
void main() => print([first(), next()]);
`,
    });
    const { graph } = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    const plus = graph.nodes.find(({ properties }) => properties.name === 'plus');
    expect(plus?.properties).toMatchObject({ startLine: 0, endLine: 1 });
    expect([...graph.iterRelationshipsByType('CALLS')]).toContainEqual(
      expect.objectContaining({
        sourceId: 'Function:calls.dart:first',
        targetId: 'Function:calls.dart:bound',
      }),
    );
  } finally {
    cleanupTempDirSync(repo);
  }
}, 120_000);
