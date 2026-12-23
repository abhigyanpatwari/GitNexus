import { describe, expect, it } from 'vitest';
import { findDanglingEdges, getRelationships, useFixture } from './resolvers/helpers.js';

const direct = `
struct Impl { static void run(); };
void Impl::run() {}
void caller() { Impl::run(); }
`;

const usingAlias = `
struct Impl { static void run(); };
void Impl::run() {}
using Alias = Impl;
void caller() { Alias::run(); }
`;

const typedefAlias = `
struct Impl { static void run(); };
void Impl::run() {}
typedef Impl T;
void caller() { T::run(); }
`;

const chained = `
struct Impl { static void run(); };
void Impl::run() {}
using Alias = Impl;
using Next = Alias;
void caller() { Next::run(); }
`;

const qualifiedTarget = `
namespace api { struct Impl { static void run(); }; }
void api::Impl::run() {}
using Alias = api::Impl;
void caller() { Alias::run(); }
`;

const headerAlias = {
  'impl.h': `struct Impl { static void run(); };\nusing Alias = Impl;\n`,
  'main.cpp': `#include "impl.h"\nvoid Impl::run() {}\nvoid caller() { Alias::run(); }\n`,
};

const ambiguous = `
struct Left { static void run(); };
struct Right { static void run(); };
void Left::run() {}
void Right::run() {}
using Alias = Left;
using Alias = Right;
void caller() { Alias::run(); }
`;

const pointer = `
struct Impl { static void run(); };
void Impl::run() {}
using Alias = Impl*;
void caller() { Alias::run(); }
`;

const laterAlias = `
struct Impl { static void run(); };
void Impl::run() {}
void caller() { Alias::run(); }
using Alias = Impl;
`;

const instanceAlias = `
struct Impl { void run(); };
void Impl::run() {}
using Alias = Impl;
void caller() { Alias value; value.run(); }
`;

const qualifiedReceiver = `
namespace api {
  struct Impl { static void run(); };
  using Alias = Impl;
}
void api::Impl::run() {}
void caller() { api::Alias::run(); }
`;

const outerBeforeLocal = `
struct Left { static void run(); };
void Left::run() {}
using Alias = Left;
void caller() {
  Alias::run();
  using Alias = Left;
}
`;

const shadowedClass = `
struct Alias { static void run(); };
void Alias::run() {}
struct Impl { static void run(); };
void Impl::run() {}
void caller() { using Alias = Impl; Alias::run(); }
`;

function runTarget(result: ReturnType<ReturnType<typeof useFixture>>, caller = 'caller'): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === 'run')
    .map((edge) => edge.targetFilePath)
    .sort();
}

describe('C++ type-alias qualified calls', () => {
  const directRun = useFixture('cpp-alias-direct', { 'main.cpp': direct });
  const usingRun = useFixture('cpp-alias-using', { 'main.cpp': usingAlias });
  const typedefRun = useFixture('cpp-alias-typedef', { 'main.cpp': typedefAlias });
  const chainedRun = useFixture('cpp-alias-chain', { 'main.cpp': chained });
  const qualifiedRun = useFixture('cpp-alias-qualified', { 'main.cpp': qualifiedTarget });
  const headerRun = useFixture('cpp-alias-header', headerAlias);
  const ambiguousRun = useFixture('cpp-alias-ambiguous', { 'main.cpp': ambiguous });
  const pointerRun = useFixture('cpp-alias-pointer', { 'main.cpp': pointer });
  const laterRun = useFixture('cpp-alias-later', { 'main.cpp': laterAlias });
  const instanceRun = useFixture('cpp-alias-instance', { 'main.cpp': instanceAlias });
  const qualifiedReceiverRun = useFixture('cpp-alias-qualified-receiver', {
    'main.cpp': qualifiedReceiver,
  });
  const shadowedRun = useFixture('cpp-alias-shadow', { 'main.cpp': shadowedClass });
  const outerRun = useFixture('cpp-alias-outer', { 'main.cpp': outerBeforeLocal });

  it('keeps the direct class spelling', () => {
    expect(findDanglingEdges(directRun())).toEqual([]);
    expect(runTarget(directRun())).toEqual(['main.cpp']);
  });

  it.each([
    ['using alias', usingRun],
    ['typedef', typedefRun],
    ['alias chain', chainedRun],
    ['qualified target', qualifiedRun],
  ] as const)('resolves %s to Impl::run', (_name, run) => {
    expect(findDanglingEdges(run())).toEqual([]);
    expect(runTarget(run())).toEqual(['main.cpp']);
  });

  it('resolves an alias declared in an included header', () => {
    expect(runTarget(headerRun())).toEqual(['impl.h']);
  });

  it('resolves an instance call through an alias-typed receiver', () => {
    expect(runTarget(instanceRun())).toEqual(['main.cpp']);
  });

  it('resolves a namespace-qualified alias receiver to that namespace class', () => {
    const targets = getRelationships(qualifiedReceiverRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.Impl.run#0']);
  });

  it('still sees an outer alias before a later local alias declaration', () => {
    const targets = getRelationships(outerRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:Left.run#0']);
  });

  it('lets a local alias hide a same-named class', () => {
    const targets = getRelationships(shadowedRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:Impl.run#0']);
  });

  it.each([
    ['two aliases of the same name', ambiguousRun],
    ['pointer alias', pointerRun],
    ['alias declared after the call', laterRun],
  ] as const)('emits no edge for %s', (_name, run) => {
    expect(runTarget(run())).toEqual([]);
  });
});
