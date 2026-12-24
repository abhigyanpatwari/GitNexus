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

const twoNamespaces = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
namespace other { struct Other { static void run(); }; using Alias = Other; }
void api::Impl::run() {}
void other::Other::run() {}
void caller() { api::Alias::run(); other::Alias::run(); }
`;

const wrongQualifier = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
namespace other { struct Other { static void run(); }; }
void api::Impl::run() {}
void other::Other::run() {}
void caller() { other::Alias::run(); }
`;

const namespacedUnqualified = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
void api::Impl::run() {}
void caller() { Alias::run(); }
`;

const namespacedHeader = {
  'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
  'main.cpp': '#include "api.h"\nvoid api::Impl::run() {}\nvoid caller() { api::Alias::run(); }\n',
};

const qualifiedTargetInstance = `
namespace api { struct Impl { void run(); }; }
void api::Impl::run() {}
using Alias = api::Impl;
void caller() { Alias value; value.run(); }
`;

const nestedAlias = `
struct Outer { struct Inner { static void run(); }; };
void Outer::Inner::run() {}
using Alias = Outer::Inner;
void caller() { Alias::run(); }
`;

const qualifiedDespiteClass = `
struct Alias { static void run(); };
void Alias::run() {}
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
void api::Impl::run() {}
void caller() { api::Alias::run(); }
`;

const insideNamespace = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; void caller() { Alias::run(); } }
void api::Impl::run() {}
`;

const otherNamespace = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
namespace other { void caller() { Alias::run(); api::Alias::run(); } }
void api::Impl::run() {}
`;

const namespacedInstance = `
namespace api { struct Impl { void run(); }; using Alias = Impl; }
void api::Impl::run() {}
void caller() { Alias value; value.run(); }
`;

const headerInsideNamespace = {
  'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
  'main.cpp':
    '#include "api.h"\nvoid api::Impl::run() {}\nnamespace api { void caller() { Alias::run(); } }\n',
};

const usingImportedAlias = {
  'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
  'main.cpp':
    '#include "api.h"\nvoid api::Impl::run() {}\nusing api::Alias;\nvoid caller() { Alias::run(); }\n',
};

const usingNamespaceAlias = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
void api::Impl::run() {}
using namespace api;
void caller() { Alias::run(); }
`;

const unqualifiedNamespacedTarget = `
namespace api { struct Impl { static void run(); }; }
void api::Impl::run() {}
using Alias = Impl;
void caller() { Alias::run(); }
`;

const sameFileReopen = `
namespace api { struct Impl { static void run(); }; using Alias = Impl; }
void api::Impl::run() {}
namespace api { void caller() { Alias::run(); } }
`;

const inlineNamespace = `
namespace api { inline namespace v1 { struct Impl { static void run(); }; using Alias = Impl; } void caller() { Alias::run(); } }
void api::v1::Impl::run() {}
`;

const nestedQualified = `
namespace api { namespace inner { struct Impl { static void run(); }; using Alias = Impl; } }
void api::inner::Impl::run() {}
void caller() { api::inner::Alias::run(); }
`;

const qualifiedInstance = `
namespace api { struct Impl { void run(); }; using Alias = Impl; }
void api::Impl::run() {}
void caller() { api::Alias value; value.run(); }
`;

const usingAfterCall = {
  'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
  'main.cpp':
    '#include "api.h"\nvoid api::Impl::run() {}\nvoid caller() { Alias::run(); }\nusing api::Alias;\n',
};

const includeAfterCall = {
  'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
  'main.cpp':
    'namespace api { void caller() { Alias::run(); } }\n#include "api.h"\nvoid api::Impl::run() {}\n',
};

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
  const twoNamespaceRun = useFixture('cpp-alias-two-namespaces', { 'main.cpp': twoNamespaces });
  const wrongQualifierRun = useFixture('cpp-alias-wrong-qualifier', { 'main.cpp': wrongQualifier });
  const namespacedUnqualifiedRun = useFixture('cpp-alias-namespaced-unqualified', {
    'main.cpp': namespacedUnqualified,
  });
  const namespacedHeaderRun = useFixture('cpp-alias-namespaced-header', namespacedHeader);
  const qualifiedTargetInstanceRun = useFixture('cpp-alias-qualified-target-instance', {
    'main.cpp': qualifiedTargetInstance,
  });
  const nestedAliasRun = useFixture('cpp-alias-nested', { 'main.cpp': nestedAlias });
  const qualifiedDespiteClassRun = useFixture('cpp-alias-qualified-class-shadow', {
    'main.cpp': qualifiedDespiteClass,
  });
  const insideNamespaceRun = useFixture('cpp-alias-inside-namespace', {
    'main.cpp': insideNamespace,
  });
  const otherNamespaceRun = useFixture('cpp-alias-other-namespace', { 'main.cpp': otherNamespace });
  const namespacedInstanceRun = useFixture('cpp-alias-namespaced-instance', {
    'main.cpp': namespacedInstance,
  });
  const headerInsideNamespaceRun = useFixture(
    'cpp-alias-header-inside-namespace',
    headerInsideNamespace,
  );
  const usingImportedAliasRun = useFixture('cpp-alias-using-imported', usingImportedAlias);
  const usingNamespaceAliasRun = useFixture('cpp-alias-using-namespace', {
    'main.cpp': usingNamespaceAlias,
  });
  const unqualifiedNamespacedTargetRun = useFixture('cpp-alias-unqualified-namespaced-target', {
    'main.cpp': unqualifiedNamespacedTarget,
  });
  const sameFileReopenRun = useFixture('cpp-alias-same-file-reopen', {
    'main.cpp': sameFileReopen,
  });
  const inlineNamespaceRun = useFixture('cpp-alias-inline-namespace', {
    'main.cpp': inlineNamespace,
  });
  const nestedQualifiedRun = useFixture('cpp-alias-nested-qualified', {
    'main.cpp': nestedQualified,
  });
  const qualifiedInstanceRun = useFixture('cpp-alias-qualified-instance', {
    'main.cpp': qualifiedInstance,
  });
  const usingAfterCallRun = useFixture('cpp-alias-using-after-call', usingAfterCall);
  const includeAfterCallRun = useFixture('cpp-alias-include-after-call', includeAfterCall);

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

  it('keeps same-named aliases in separate namespaces apart', () => {
    const targets = getRelationships(twoNamespaceRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId)
      .sort();
    expect(targets).toEqual([
      'Method:main.cpp:api.Impl.run#0',
      'Method:main.cpp:other.Other.run#0',
    ]);
  });

  it('resolves a namespaced alias declared in an included header', () => {
    const targets = getRelationships(namespacedHeaderRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:api.h:api.Impl.run#0']);
  });

  it('resolves an instance call through an alias of a qualified class', () => {
    expect(runTarget(qualifiedTargetInstanceRun())).toEqual(['main.cpp']);
  });

  it('resolves an alias of a nested class', () => {
    const targets = getRelationships(nestedAliasRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:Outer.Inner.run#0']);
  });

  it('resolves an unqualified alias call inside the owning namespace', () => {
    const targets = getRelationships(insideNamespaceRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.Impl.run#0']);
  });

  it('keeps a qualified call from another namespace and drops the unqualified one', () => {
    const targets = getRelationships(otherNamespaceRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.Impl.run#0']);
  });

  it('resolves an unqualified alias call inside a reopened included namespace', () => {
    const targets = getRelationships(headerInsideNamespaceRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:api.h:api.Impl.run#0']);
  });

  it('resolves a namespaced alias imported by a using declaration', () => {
    const targets = getRelationships(usingImportedAliasRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:api.h:api.Impl.run#0']);
  });

  it('resolves an alias declared in an earlier part of the same namespace', () => {
    const targets = getRelationships(sameFileReopenRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.Impl.run#0']);
  });

  it('resolves an alias declared in an inline namespace', () => {
    const targets = getRelationships(inlineNamespaceRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.v1.Impl.run#0']);
  });

  it('resolves a nested namespace-qualified alias', () => {
    const targets = getRelationships(nestedQualifiedRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.inner.Impl.run#0']);
  });

  it('resolves an instance call through a namespace-qualified alias', () => {
    expect(runTarget(qualifiedInstanceRun())).toEqual(['main.cpp']);
  });

  it('resolves a namespaced alias imported by a using namespace', () => {
    const targets = getRelationships(usingNamespaceAliasRun(), 'CALLS')
      .filter((edge) => edge.source === 'caller' && edge.target === 'run')
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(['Method:main.cpp:api.Impl.run#0']);
  });

  it('follows a qualified alias even when a class shares the alias name', () => {
    const targets = getRelationships(qualifiedDespiteClassRun(), 'CALLS')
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
    ['qualifier that does not name the alias', wrongQualifierRun],
    ['unqualified call to a namespaced alias', namespacedUnqualifiedRun],
    ['instance call through a namespaced alias', namespacedInstanceRun],
    ['unqualified alias of a namespaced class', unqualifiedNamespacedTargetRun],
    ['using declaration written after the call', usingAfterCallRun],
    ['namespace alias included after the call', includeAfterCallRun],
  ] as const)('emits no edge for %s', (_name, run) => {
    expect(runTarget(run())).toEqual([]);
  });
});
