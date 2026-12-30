import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from '../../../support/fixtures.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { writeFixtureRepo } from '../../../../../test/helpers/resolution-graph.js';

const tempDirs: string[] = [];

function createTempRepo(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-${prefix}-`));
  tempDirs.push(dir);
  writeFixtureRepo(dir, files);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Go member scope IDs (#2874)', () => {
  it('leaves callable ids of languages without qualified member ids unchanged', async () => {
    // Go resolves a receiver owner, but it does not opt into qualified member
    // ids, so a closure inside a receiver method keeps its method-only prefix.
    const repo = createTempRepo('go-closure-id', {
      'closure.go':
        'package main\n\ntype User struct{}\n\nfunc (u *User) Save() {\n\tx := func() {}\n\tx()\n}\n',
    });
    const res = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    const fnIds: string[] = [];
    res.graph.forEachNode((n) => {
      if (n.label === 'Function' && n.id.startsWith('Function:closure.go:')) fnIds.push(n.id);
    });
    expect(fnIds).toEqual(['Function:closure.go:Save.x@5:1']);
  }, 60000);
});
