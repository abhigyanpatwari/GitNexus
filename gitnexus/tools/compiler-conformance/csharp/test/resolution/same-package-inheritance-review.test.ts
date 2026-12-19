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
      'cs/src/Feature/C.cs': `namespace P {
class C : B<int> {}
class Plain : B {}
}
`,
      'cs/src/Feature/B.cs': `namespace P {
class B {}
}
`,
      'cs/src/Generic/B.cs': `namespace P {
class B<T> {}
}
`,
      'cs/other/B.cs': `namespace Other {
class B {}
}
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
  it('matches the written C# generic arity before path proximity', () => {
    expect(bases('C', 'cs/src/Feature/C.cs')).toEqual(['cs/src/Generic/B.cs']);
  });
  it('keeps the non-generic C# base distinct', () => {
    expect(bases('Plain', 'cs/src/Feature/C.cs')).toEqual(['cs/src/Feature/B.cs']);
  });
});
