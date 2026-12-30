import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, restoreEnv, stubEnv } from '../../../support/fixtures.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { createTempDir } from '../../../../../test/helpers/test-db.js';
import { commitAll } from '../../../../../test/helpers/temp-git-repo.js';
import {
  CALLBACKS,
  makeRepo,
  OPTIONS,
  stubIsolatedStorage,
} from '../../../../../test/helpers/incremental-resolution.js';

it('reuses an Objective-C header with compile flags before and after adding C++', async () => {
  const temp = await createTempDir();
  try {
    const root = await fs.realpath(temp.dbPath);
    stubIsolatedStorage(root, stubEnv);
    const repo = path.join(root, 'headers');
    await makeRepo(repo, {
      'Foo.h': '@interface Foo\n- (int)value;\n@end\n',
      'Foo.m': '#import "Foo.h"\n@implementation Foo\n- (int)value { return 7; }\n@end\n',
      'compile_flags.txt': '-Iinc\n',
    });
    const analyze = () => runFullAnalysis(repo, OPTIONS, CALLBACKS);
    await analyze();
    expect((await analyze()).alreadyUpToDate).toEqual(true);

    await fs.writeFile(path.join(repo, 'answer.cpp'), 'int answer() { return 42; }\n');
    commitAll(repo, 'add C++ translation unit');
    const mixed = await analyze();
    expect(mixed.incrementalStats).toMatchObject({ writeMode: 'incremental' });
    expect((await analyze()).alreadyUpToDate).toEqual(true);
  } finally {
    await closeLbug();
    restoreEnv();
    await temp.cleanup();
  }
}, 180_000);
