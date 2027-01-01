import { afterAll, beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { cppMacroIncludeVisitCount } from '../../../../../dist/core/ingestion/languages/cpp/macro-expansion.js';

function callsFrom(result: Awaited<ReturnType<typeof runPipelineFromRepo>>, caller: string) {
  return [...result.graph.iterRelationships()]
    .filter(
      (edge) =>
        edge.type === 'CALLS' && result.graph.getNode(edge.sourceId)?.properties.name === caller,
    )
    .map((edge) => {
      const target = result.graph.getNode(edge.targetId);
      return `${target?.properties.filePath}:${target?.properties.name}`;
    })
    .sort();
}

describe('C++ conservative macro call expansion', () => {
  let root: string;
  let result: Awaited<ReturnType<typeof runPipelineFromRepo>>;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-macro-expansion-'));
    await fs.writeFile(path.join(root, 'util.h'), '#define MAKE() build()\n');
    await fs.writeFile(
      path.join(root, 'guarded.h'),
      '#ifndef GUARDED_H\n#define GUARDED_H\n#define GUARDED_MAKE() guarded_build()\n#endif\n',
    );
    await fs.writeFile(
      path.join(root, 'main.cpp'),
      `
#include "util.h"
#include "guarded.h"
void GO(int) {}
#define CALL(x) real_impl(x)
#define GO real_impl
#define INNER real_impl
#define ALIAS INNER
#define STR(x) #x
#define BOTH() real_impl(1); build()
void real_impl(int i) {}
void real_impl() {}
void build() {}
void guarded_build() {}
void wrapper() { CALL(3); }
void useName() { GO(5); }
void header() { MAKE(); }
void guarded() { GUARDED_MAKE(); }
void nested() { ALIAS(4); }
void stringify() { STR(1); }
void ambiguous() { BOTH(); }
void beforeInclude() { LATE(); }
#include "late.h"
void afterInclude() { LATE(); }
void direct() { build(); real_impl(6); }
#undef GO
void afterUndef() { GO(2); }
`,
    );
    await fs.writeFile(path.join(root, 'late.h'), '#define LATE() build()\n');
    await fs.writeFile(
      path.join(root, 'undef.cpp'),
      `
void GO(int) {}
void real_impl(int) {}
#define GO real_impl
void beforeUndef() { GO(1); }
#undef GO
void afterUndefCall() { GO(2); }
void directGo() { GO(3); }
`,
    );
    await fs.writeFile(
      path.join(root, 'cond-undef.cpp'),
      `
void GO(int) {}
void real_impl(int) {}
#define GO real_impl
#if 0
#undef GO
#endif
void condUndefBefore() { GO(1); }
`,
    );
    await fs.writeFile(path.join(root, 'kill.h'), '#undef GO\n');
    await fs.writeFile(
      path.join(root, 'cond-include.cpp'),
      `
void GO(int) {}
void real_impl(int) {}
#define GO real_impl
#if 0
#include "kill.h"
#endif
void condInclude() { GO(1); }
`,
    );
    await fs.writeFile(
      path.join(root, 'alias.cpp'),
      `
void CALL(int) {}
#define CALL(x) real_impl(x)
#define GO CALL
void real_impl(int) {}
void useAlias() { GO(3); }
void aliasWithFn() { GO(3); }
`,
    );
    await fs.writeFile(
      path.join(root, 'review.cpp'),
      `
#define TARGET(x) x ## _impl
#define WRAP(x) TARGET(x)
#define INNER(x) real_impl(x)
#define ALIAS INNER
#define NEST(x) ALIAS(x)
#define EMPTY(x) real_impl()
#define SELF A
#define CYCLE() SELF()
void TARGET(int) {}
void INNER(int) {}
void real_impl(int) {}
void real_impl() {}
void real_impl(char) {}
void A() {}
void wrapPaste() { WRAP(foo); }
void wrapAlias() { NEST(1); }
void emptyArg() { EMPTY(); }
void arityDrop() { EMPTY(1); }
void nestedSelf() { CYCLE(); }
#define REPLACE(x) real_impl(1)
void staleArg() { REPLACE('a'); }
`,
    );
    await fs.writeFile(path.join(root, 'go.h'), '#define GO real_impl\n');
    await fs.writeFile(path.join(root, 'cycle-a.h'), '#include "cycle-b.h"\n');
    await fs.writeFile(path.join(root, 'cycle-b.h'), '#include "cycle-a.h"\n#define CYCLE_GO real_impl\n');
    await fs.writeFile(
      path.join(root, 'cycle.cpp'),
      `
#include "cycle-a.h"
void CYCLE_GO(int) {}
void real_impl(int) {}
void cycleFirst() { CYCLE_GO(1); }
#undef CYCLE_GO
#include "cycle-a.h"
void cycleSecond() { CYCLE_GO(2); }
`,
    );
    await fs.writeFile(
      path.join(root, 'reinclude.cpp'),
      `
#include "go.h"
void GO(int) {}
void real_impl(int) {}
void other(int) {}
void reincludeFirst() { GO(1); }
#undef GO
#include "go.h"
void reincludeSecond() { GO(2); }
#define GO other
#include "go.h"
void reincludeAfterLocal() { GO(3); }
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ['wrapper', ['main.cpp:real_impl']],
    ['useName', ['main.cpp:real_impl']],
    ['header', ['main.cpp:build']],
    ['guarded', ['main.cpp:guarded_build']],
    ['nested', ['main.cpp:real_impl']],
    ['afterInclude', ['main.cpp:build']],
    ['direct', ['main.cpp:build', 'main.cpp:real_impl']],
    ['beforeUndef', ['undef.cpp:real_impl']],
    ['afterUndefCall', ['undef.cpp:GO']],
    ['directGo', ['undef.cpp:GO']],
    ['useAlias', ['alias.cpp:real_impl']],
    ['aliasWithFn', ['alias.cpp:real_impl']],
    ['wrapAlias', ['review.cpp:real_impl']],
    ['emptyArg', ['review.cpp:real_impl']],
    ['arityDrop', ['review.cpp:real_impl']],
    ['nestedSelf', ['review.cpp:A']],
    ['reincludeFirst', ['reinclude.cpp:real_impl']],
    ['reincludeSecond', ['reinclude.cpp:real_impl']],
    ['reincludeAfterLocal', ['reinclude.cpp:real_impl']],
    ['cycleFirst', ['cycle.cpp:real_impl']],
    ['cycleSecond', ['cycle.cpp:real_impl']],
  ] as const)('%s resolves to %j', (caller, targets) => {
    expect(callsFrom(result, caller)).toEqual([...targets]);
  });

  it.each([
    'stringify',
    'ambiguous',
    'beforeInclude',
    'condUndefBefore',
    'condInclude',
    'wrapPaste',
  ] as const)('%s emits no CALLS edge', (caller) => {
    expect(callsFrom(result, caller)).toEqual([]);
  });

  it('does not bind the still-defined GO call to the same-named function', () => {
    expect(callsFrom(result, 'useName')).not.toContain('main.cpp:GO');
  });

  it('does not bind a dead-branch #undef call to GO', () => {
    expect(callsFrom(result, 'condUndefBefore')).not.toContain('cond-undef.cpp:GO');
    expect(callsFrom(result, 'condUndefBefore')).toEqual([]);
  });

  it('does not bind an object-like alias call to a same-named function', () => {
    expect(callsFrom(result, 'aliasWithFn')).not.toContain('alias.cpp:CALL');
  });

  it('does not bind an arity-changing expansion to the one-argument overload', () => {
    const ids = [...result.graph.iterRelationships()]
      .filter(
        (edge) =>
          edge.type === 'CALLS' &&
          result.graph.getNode(edge.sourceId)?.properties.name === 'arityDrop',
      )
      .map((edge) => edge.targetId);
    expect(ids).toEqual(['Function:review.cpp:real_impl#0']);
  });

  it('does not keep the source argument type after a replacement changes the argument', () => {
    const ids = [...result.graph.iterRelationships()]
      .filter(
        (edge) =>
          edge.type === 'CALLS' &&
          result.graph.getNode(edge.sourceId)?.properties.name === 'staleArg',
      )
      .map((edge) => edge.targetId);
    expect(ids).toEqual(['Function:review.cpp:real_impl#1~int']);
  });
});

describe('C++ macro include traversal', () => {
  it('visits each shared header a bounded number of times on a diamond graph', async () => {
    const diamond = await fs.mkdtemp(path.join(os.tmpdir(), 'cpp-macro-diamond-'));
    try {
      await fs.writeFile(path.join(diamond, 'leaf.h'), '#define LEAF() leaf_fn()\nvoid leaf_fn() {}\n');
      let prev = ['leaf.h'];
      for (let layer = 0; layer < 8; layer++) {
        const next: string[] = [];
        for (const side of ['a', 'b']) {
          const name = `l${layer}${side}.h`;
          await fs.writeFile(
            path.join(diamond, name),
            prev.map((file) => `#include "${file}"\n`).join(''),
          );
          next.push(name);
        }
        prev = next;
      }
      await fs.writeFile(
        path.join(diamond, 'main.cpp'),
        prev.map((file) => `#include "${file}"\n`).join('') +
          'void ordinary() { leaf_fn(); }\nvoid macroCall() { LEAF(); }\n',
      );
      await runPipelineFromRepo(diamond, () => {}, {});
      expect(cppMacroIncludeVisitCount()).toBeLessThan(200);
    } finally {
      await fs.rm(diamond, { recursive: true, force: true });
    }
  }, 120000);
});
