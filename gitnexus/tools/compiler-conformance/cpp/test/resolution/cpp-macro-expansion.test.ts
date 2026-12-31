import { afterAll, beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';

function callsFrom(result: Awaited<ReturnType<typeof runPipelineFromRepo>>, caller: string) {
  return [...result.graph.iterRelationships()]
    .filter(
      (edge) =>
        edge.type === 'CALLS' && result.graph.getNode(edge.sourceId)?.properties.name === caller,
    )
    .map((edge) => result.graph.getNode(edge.targetId)?.properties.name)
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
#define CALL(x) real_impl(x)
#define GO real_impl
#define INNER real_impl
#define ALIAS INNER
#define STR(x) #x
#define BOTH() real_impl(1); build()
void real_impl(int i) {}
void build() {}
void guarded_build() {}
void GO(int) {}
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
    await fs.writeFile(
      path.join(root, 'alias.cpp'),
      `
#define CALL(x) real_impl(x)
#define GO CALL
void real_impl(int) {}
void useAlias() { GO(3); }
void CALL(int) {}
void aliasWithFn() { GO(3); }
`,
    );
    result = await runPipelineFromRepo(root, () => {}, {});
  }, 120000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ['wrapper', ['real_impl']],
    ['useName', ['real_impl']],
    ['header', ['build']],
    ['guarded', ['guarded_build']],
    ['nested', ['real_impl']],
    ['afterInclude', ['build']],
    ['direct', ['build', 'real_impl']],
    ['beforeUndef', ['real_impl']],
    ['afterUndefCall', ['GO']],
    ['directGo', ['GO']],
    ['useAlias', ['real_impl']],
    ['aliasWithFn', ['real_impl']],
  ] as const)('%s resolves to %j', (caller, targets) => {
    expect(callsFrom(result, caller)).toEqual([...targets]);
  });

  it.each(['stringify', 'ambiguous', 'beforeInclude', 'condUndefBefore'] as const)(
    '%s emits no CALLS edge',
    (caller) => {
      expect(callsFrom(result, caller)).toEqual([]);
    },
  );

  it('does not bind the still-defined GO call to the same-named function', () => {
    expect(callsFrom(result, 'useName')).not.toContain('GO');
  });

  it('does not bind a dead-branch #undef call to GO', () => {
    expect(callsFrom(result, 'condUndefBefore')).not.toContain('GO');
    expect(callsFrom(result, 'condUndefBefore')).toEqual([]);
  });

  it('does not bind an object-like alias call to a same-named function', () => {
    expect(callsFrom(result, 'aliasWithFn')).not.toContain('CALL');
  });
});
