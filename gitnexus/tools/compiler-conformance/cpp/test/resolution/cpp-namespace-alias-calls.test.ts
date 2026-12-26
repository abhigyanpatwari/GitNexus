import { afterAll, beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

describe('C++ calls qualified through a namespace alias', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-namespace-alias-calls-'));
    await fs.writeFile(
      path.join(root, 'lib.h'),
      `
namespace a { namespace b { void process(); } }
namespace shared = a::b;
`,
    );
    await fs.writeFile(path.join(root, 'other.h'), 'namespace h { void process(); }\n');
    await fs.writeFile(
      path.join(root, 'main.cpp'),
      `
#include "lib.h"
#include "other.h"
namespace x = a::b;
namespace y = x;
namespace outer = a;
void direct() { a::b::process(); }
void aliased() { x::process(); }
void chained() { y::process(); }
void nested() { outer::b::process(); }
void from_header() { shared::process(); }
namespace client {
namespace h = a::b;
void scoped() { h::process(); }
}
void outside_scope() { h::process(); }
namespace other {
struct x { static void process(); };
void class_hides_alias() { x::process(); }
}
void before_alias() { late::process(); }
namespace late = a::b;
void global_alias() { ::x::process(); }
struct k { static void process(); };
namespace n {
namespace k = a::b;
void nearer_alias() { k::process(); }
}
namespace m { namespace inner = a::b; }
void inner_alias() { m::inner::process(); }
namespace r { namespace z = a::b; }
namespace r {
void reopened() { z::process(); }
}
namespace lib2 { inline namespace v1 { namespace api = a::b; } }
void inline_alias() { lib2::api::process(); }
namespace g { namespace api = a::b; }
namespace client2 {
void later_namespace() { g::api::process(); }
namespace g {}
}
namespace lib { namespace nested = a::b; }
void local_type() {
  struct lib { struct nested { static void process(); }; };
  lib::nested::process();
}
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });
  function targets(caller: string): string[] {
    return [...result.graph.iterRelationships()]
      .filter(
        (edge) =>
          edge.type === 'CALLS' &&
          result.graph.getNode(edge.sourceId)?.properties.name === caller &&
          result.graph.getNode(edge.targetId)?.properties.name === 'process',
      )
      .map((edge) => edge.targetId)
      .sort();
  }
  it.each([
    'direct',
    'aliased',
    'chained',
    'nested',
    'from_header',
    'scoped',
    'global_alias',
    'nearer_alias',
    'inner_alias',
    'reopened',
    'inline_alias',
    'later_namespace',
  ])('%s resolves to the namespace the alias names', (caller) => {
    expect(targets(caller)).toEqual(['Function:lib.h:process#0']);
  });
  it('keeps the real namespace outside the alias scope', () => {
    expect(targets('outside_scope')).toEqual(['Function:other.h:process#0']);
  });
  it('lets a class with the alias name hide it', () => {
    expect(targets('class_hides_alias')).toEqual(['Method:main.cpp:other.x.process#0']);
  });
  it('lets a local class hide an alias reached through the same name', () => {
    expect(targets('local_type')).not.toContain('Function:lib.h:process#0');
  });
  it('ignores an alias declared after the call', () => {
    expect(targets('before_alias')).toEqual([]);
  });
});
