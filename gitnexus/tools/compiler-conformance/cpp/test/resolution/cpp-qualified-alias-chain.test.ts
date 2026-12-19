import { afterAll, beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

describe('C++ chained namespace alias receiver types', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-alias-chain-'));
    await fs.writeFile(
      path.join(root, 'main.cpp'),
      `
namespace impl { struct C { int m(); }; }
namespace first = impl;
namespace second = first;
struct Decoy { int m(); };
struct Holder { second::C c; int field_call() { return c.m(); } };
int brace_call() { auto c = second::C{}; return c.m(); }
second::C make();
namespace factory { second::C make(); }
int alias_return_inline() { return make().m(); }
int alias_return_bound() { auto c = make(); return c.m(); }
int qualified_alias_return_inline() { return factory::make().m(); }
int qualified_alias_return_bound() { auto c = factory::make(); return c.m(); }
int consumer_shadow() { using second = Decoy; return make().m(); }
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });
  it.each([
    'field_call',
    'brace_call',
    'alias_return_inline',
    'alias_return_bound',
    'qualified_alias_return_inline',
    'qualified_alias_return_bound',
    'consumer_shadow',
  ])('%s resolves the canonical alias target', (caller) => {
    expect(
      [...result.graph.iterRelationships()]
        .filter(
          (edge) =>
            edge.type === 'CALLS' &&
            result.graph.getNode(edge.sourceId)?.properties.name === caller &&
            result.graph.getNode(edge.targetId)?.properties.name === 'm',
        )
        .map((edge) => edge.targetId),
    ).toEqual(['Method:main.cpp:impl.C.m#0']);
  });
});
