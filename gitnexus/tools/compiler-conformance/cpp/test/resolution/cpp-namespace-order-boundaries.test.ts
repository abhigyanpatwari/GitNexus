import {
  afterAll,
  beforeAll,
  describe,
  expect,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

const relativeNamespace = useFixture(
  'cpp-detached-namespace',
  {
    'Global.hpp': `namespace visible { inline void locate() {} }
namespace detail {
  inline void run() {}
  namespace nested { inline void work() {} }
}`,
    'Api.hpp': `namespace api {
  inline namespace v1 {
    namespace detail {
      inline void run() {}
      namespace nested { inline void work() {} }
    }
  }
  struct Task { void resume(); void absolute(); };
}`,
    'Separate.cpp': 'namespace api { namespace visible { void locate() {} } }',
    'Calls.cpp': `#include "Global.hpp"
#include "Api.hpp"
void api::Task::resume() { detail::run(); detail::nested::work(); }
void api::Task::absolute() { ::detail::run(); }
namespace api { void local() { detail::run(); visible::locate(); } }
void outside() { detail::run(); detail::nested::work(); }
void deep() { ::api::detail::nested::work(); }
void versioned() { api::v1::detail::nested::work(); }`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('looks up the first namespace in the scope of an out-of-line method', () => {
  const calls = getRelationships(relativeNamespace(), 'CALLS');
  expect(calls.map(({ source, rel }) => `${source} -> ${rel.targetId}`).sort()).toEqual([
    'absolute -> Function:Global.hpp:run#0',
    'deep -> Function:Api.hpp:work#0',
    'local -> Function:Api.hpp:run#0',
    'local -> Function:Global.hpp:locate#0',
    'outside -> Function:Global.hpp:run#0',
    'outside -> Function:Global.hpp:work#0',
    'resume -> Function:Api.hpp:run#0',
    'resume -> Function:Api.hpp:work#0',
    'versioned -> Function:Api.hpp:work#0',
  ]);
});

describe('C++ namespace spelling and header order', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-namespace-order-'));
    const sources: Record<string, string> = {
      'z_provider.h': 'namespace one { struct FirstProduct { int m(); }; } namespace first = one;',
      'a_consumer.h':
        '#include "z_provider.h"\nnamespace second = first; struct FirstHolder { second::FirstProduct c; int first_use() { return c.m(); } };',
      'a_provider.h':
        'namespace two { struct SecondProduct { int m(); }; } namespace before = two;',
      'z_consumer.h':
        '#include "a_provider.h"\nnamespace after = before; struct SecondHolder { after::SecondProduct c; int second_use() { return c.m(); } };',
      'main.cpp': `
#include "a_consumer.h"
#include "z_consumer.h"
namespace outer {
namespace lib { inline namespace v1 { struct RelativeProduct { int m(); }; } }
struct Decoy { int m(); };
void relative_brace() { auto x = lib::RelativeProduct{}; x.m(); }
struct RelativeHolder { lib::RelativeProduct field; void relative_field() { field.m(); } };
}
`,
    };
    for (const [name, source] of Object.entries(sources))
      await fs.writeFile(path.join(root, name), source);
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);
  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });
  it.each([
    ['relative_brace', 'Method:main.cpp:outer.lib.v1.RelativeProduct.m#0'],
    ['relative_field', 'Method:main.cpp:outer.lib.v1.RelativeProduct.m#0'],
    ['first_use', 'Method:z_provider.h:one.FirstProduct.m#0'],
    ['second_use', 'Method:a_provider.h:two.SecondProduct.m#0'],
  ])('%s resolves its own namespace', (caller, target) => {
    expect(
      [...result.graph.iterRelationships()]
        .filter(
          (edge) =>
            edge.type === 'CALLS' &&
            result.graph.getNode(edge.sourceId)?.properties.name === caller &&
            result.graph.getNode(edge.targetId)?.properties.name === 'm',
        )
        .map((edge) => edge.targetId),
    ).toEqual([target]);
  });
});
