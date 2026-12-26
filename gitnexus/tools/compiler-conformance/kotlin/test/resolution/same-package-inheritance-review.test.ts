import {
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('implicit inheritance candidate ownership', () => {
  let root: string;
  let result: PipelineResult;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-inheritance-review-'));
    writeFixtureRepo(root, {
      'kt/p/B.kt': `package p
open class B {
  fun topLevel() {}
}
`,
      'kt/p/C.kt': `package p
fun helper() {
  class B {
    fun invisible() {}
  }
}
class C : B()
class Outer {
  class Nested : B()
}
fun localDeriving() {
  class Local : B()
}
`,
      'kt/q/B.kt': `package q
open class B {}
`,
    });
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });
  const bases = (source: string, file: string) =>
    getRelationships(result, 'EXTENDS')
      .filter((e) => e.source === source && e.sourceFilePath === file)
      .map((e) => e.targetFilePath);
  it.each(['C', 'Nested', 'Local'])('binds Kotlin %s to the package-level class', (name) => {
    expect(bases(name, 'kt/p/C.kt')).toEqual(['kt/p/B.kt']);
  });
});
