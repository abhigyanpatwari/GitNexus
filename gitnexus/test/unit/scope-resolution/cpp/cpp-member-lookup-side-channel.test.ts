import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyCppMemberLookupSideChannel,
  clearCppMemberLookupState,
  collectCppMemberLookupSideChannel,
  cppConstantArgument,
  cppConversionTemplateOwners,
  cppTypeNameAt,
  type CppMemberLookupSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/member-lookup.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import { getCppParser } from '../../../../src/core/ingestion/languages/cpp/query.js';
import { cppScopeResolver } from '../../../../src/core/ingestion/languages/cpp/scope-resolver.js';
import {
  clearCppDependentBases,
  cppUnresolvedQualifiedBase,
  populateCppDependentBases,
} from '../../../../src/core/ingestion/languages/cpp/two-phase-lookup.js';
import { populateCppIncludedUsingClaims } from '../../../../src/core/ingestion/languages/cpp/using-bindings.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  applyCppCaptureSideChannel,
  collectCppCaptureSideChannel,
  type CppCaptureSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/capture-side-channel.js';

import {
  cppArrowObject,
  cppImplicitObjectFacts,
  cppReceiverUsesArrow,
  setCppImplicitObjects,
} from '../../../../src/core/ingestion/languages/cpp/implicit-object.js';

it.each([
  { methods: 'const', receivers: {} },
  { methods: {}, receivers: {}, arrows: ['key'] },
  { methods: {}, receivers: {}, arrows: { key: 'true' } },
  { methods: {}, receivers: {}, fields: { key: true } },
  { methods: { key: { cv: 'none' } }, receivers: {}, aliases: { key: 'public' } },
  { methods: { key: { cv: 42 } }, receivers: {} },
  { methods: {}, receivers: { key: { cv: 'none', category: 'invalid' } } },
  { methods: { key: { cv: 'const', isConversionFunction: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', conditionalExplicit: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', restrictedAccess: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', isConstrained: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', isStatic: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', isProtected: 1 } }, receivers: {} },
])('discards malformed implicit object facts from the parse worker (%#)', (payload) => {
  const file = 'broken-receiver.cpp';
  setCppImplicitObjects(file, { methods: { key: { cv: 'const' } }, receivers: {} });
  const parsed = extractParsedFile(cppProvider, 'struct X { int get() const; };', file)!;
  applyCppCaptureSideChannel({
    ...parsed,
    captureSideChannel: { kind: 'cpp', implicitObjects: payload },
  });
  expect(cppImplicitObjectFacts(file)).toBeUndefined();
});

describe('C++ member-lookup capture side-channel', () => {
  beforeEach(() => {
    clearCppMemberLookupState();
  });

  it('keeps a global forward separate from an unnamed namespace definition', () => {
    const file = 'lexical.cpp';
    const parsed = extractParsedFile(
      cppProvider,
      `template<class T = int> struct X;
namespace { template<class U> struct X {}; }`,
      file,
    );
    const classes = parsed?.localDefs.filter((def) => def.qualifiedName === 'X');
    expect(new Set(classes?.map((def) => def.nodeId)).size).toBe(2);
    const facts = collectCppMemberLookupSideChannel(file).typeNames;
    const body = facts?.find((entry) => entry.name === 'X' && entry.startLine === 2);
    expect(body?.templateArity).toBe(1);
    expect(body?.requiredTemplateArity).toBeUndefined();
  });

  it.each([
    ['int*', 'int*'],
    ['int**', 'int**'],
    ['const int*', 'const int*'],
    ['T*', 'U*'],
  ])('keeps %s from an earlier opening of the same unnamed namespace', (type, expected) => {
    const file = 'reopened.cpp';
    extractParsedFile(
      cppProvider,
      `namespace { template<class T, class A = ${type}> struct X; }
namespace { template<class U, class B> struct X {}; }`,
      file,
    );
    const body = collectCppMemberLookupSideChannel(file).typeNames?.find(
      (entry) => entry.name === 'X' && entry.startLine === 2,
    );
    expect(body).toMatchObject({
      requiredTemplateArity: 1,
      parameterSlots: [{ name: 'U' }, { name: 'B', defaultType: expected }],
    });
  });

  it('keeps unrelated worker facts when a forward default needs lexical lookup', () => {
    const file = 'unsupported-default.cpp';
    extractParsedFile(
      cppProvider,
      `struct Widget {};
template<class T = Widget> struct Box;
template<class U> struct Box {};
struct Base { void read(); };
struct Child : Base { using Base::read; friend struct Peer; };`,
      file,
    );
    const facts = collectCppMemberLookupSideChannel(file);
    const body = facts.typeNames?.find((entry) => entry.name === 'Box' && entry.startLine === 3);
    expect(body).toMatchObject({
      templateArity: 1,
      requiredTemplateArity: 0,
      parameterSlots: [
        { name: 'U', defaultType: 'Widget', defaultPosition: { startLine: 2, startCol: 27 } },
      ],
    });
    expect(facts.memberUsings).toHaveLength(1);
    expect(facts.baseEdges).toHaveLength(1);
    expect(facts.classFriends).toHaveLength(1);
    clearCppMemberLookupState();
    applyCppMemberLookupSideChannel(file, structuredClone(facts));
    expect(collectCppMemberLookupSideChannel(file)).toEqual(facts);
  });

  it.each(['42', '-7', '0x2aU', 'true', "'x'", "L'x'", "u'x'", "U'x'", "u8'x'", 'nullptr'])(
    'retains a non-type default of %s on the completed class',
    (value) => {
      const file = 'forward-value.cpp';
      extractParsedFile(
        cppProvider,
        `template<auto N = ${value}, class T = int> struct Box;
template<auto M, class U> struct Box {};`,
        file,
      );
      const body = collectCppMemberLookupSideChannel(file).typeNames?.find(
        (entry) => entry.name === 'Box' && entry.startLine === 2,
      );
      expect(body).toMatchObject({
        requiredTemplateArity: 0,
        parameterSlots: [
          { name: 'M', defaultType: value },
          { name: 'U', defaultType: 'int' },
        ],
      });
    },
  );

  it('preserves source text and offsets after a commented macro pragma', () => {
    const source = [
      'const char* message = R"(#pragma pop_macro(/* text */ "FLAG"))";',
      '#pragma pop_macro(/* café 🚀 */ "FLAG" /* saved */) // /* /* /*',
      'class Restored { int read() const; };',
    ].join('\r\n');
    const tree = getCppParser().parse(source);
    const recover = cppProvider.recoverParseTree;
    if (!recover) throw new Error('C++ recovery hook missing');
    const recovered = recover(tree, source);
    const root = recovered.rootNode;
    expect(root.hasError).toBe(false);
    expect(root.text).toBe(source);
    const [declaration] = root.descendantsOfType('class_specifier');
    expect(declaration.startIndex).toBe(source.indexOf('class Restored'));
    expect(declaration.text).toBe('class Restored { int read() const; }');
    expect(recover(recovered, source)).toBe(recovered);
  });

  it('preserves separate base facts for namesakes on the same line during worker replay', () => {
    const file = 'dependent-owners.cpp';
    const source = [
      'template<class T> struct Base {};',
      'namespace A { template<class T> struct X : Base<T> {}; }',
      'namespace B { template<class... P> struct X : P... {}; }',
    ].join(' ');
    clearCppDependentBases();
    try {
      const parsed = extractParsedFile(cppProvider, source, file);
      if (!parsed) throw new Error('missing dependent-base fixture');
      const data = collectCppCaptureSideChannel(file);
      const owners = data?.twoPhase.dependentBases.map(([owner]) => owner);
      expect(new Set(owners).size).toBe(2);
      const packs = data?.twoPhase.dependentPackBaseClasses;
      expect(packs).toHaveLength(1);
      expect(owners).toContain(packs?.[0]);
      clearCppDependentBases();
      applyCppCaptureSideChannel({ ...parsed, captureSideChannel: structuredClone(data) });
      expect(collectCppCaptureSideChannel(file)?.twoPhase).toEqual(data?.twoPhase);
    } finally {
      clearCppDependentBases();
    }
  });

  it.each([false, true])(
    'binds a dependent base name only to its primary (replay %s)',
    (replay) => {
      const file = 'dependent-specializations.cpp';
      const source = `
      namespace api {
        template<class T> struct Base {};
        template<> struct Base<int> {};
        template<class T> struct Base<T*> {};
      }
      template<class T> struct Derived : api::Base<T> {};
      template<class T> struct Derived<T*> : api::Base<T*> {};
    `;
      clearCppDependentBases();
      try {
        const parsed = extractParsedFile(cppProvider, source, file);
        if (!parsed) throw new Error('missing specialized-base fixture');
        cppScopeResolver.populateOwners(parsed);
        if (replay) {
          const data = structuredClone(collectCppCaptureSideChannel(file));
          clearCppDependentBases();
          applyCppCaptureSideChannel({ ...parsed, captureSideChannel: data });
        }
        populateCppDependentBases([parsed]);
        const defs = parsed.localDefs.filter((def) => def.ownerId !== def.nodeId);
        const bases = defs.filter((def) => def.qualifiedName === 'Base');
        const derived = defs.filter((def) => def.qualifiedName === 'Derived');
        expect(bases).toHaveLength(3);
        expect(derived).toHaveLength(2);
        for (const owner of derived) {
          const unresolved = bases.map((base) =>
            cppUnresolvedQualifiedBase(owner, 'Base', base.nodeId),
          );
          expect(unresolved).toEqual([false, true, true]);
        }
      } finally {
        clearCppDependentBases();
      }
    },
  );

  it.each([
    ['local definition', 'namespace ns { template<class T> struct Base {}; }', '', 'D.cpp', 3],
    ['direct include', '#include "A.hpp"', '', 'A.hpp', 2],
    ['forwarding header', '#include "Fwd.hpp"', '', 'A.hpp', 2],
    ['later include', '', '#include "A.hpp"', undefined, 2],
    ['ambiguous includes', '#include "A.hpp"\n#include "Other.hpp"', '', undefined, 2],
    ['only declaration is visible', '#include "A.hpp"', '', 'A.hpp', 1],
    ['only declaration is unrelated', '', '', undefined, 1],
    ['only declaration is included later', '', '#include "A.hpp"', undefined, 1],
  ] as const)('checks dependent base visibility (%s)', (_, before, after, expected, count) => {
    const base = 'namespace ns { template<class T> struct Base {}; }';
    const files = {
      'D.cpp': [before, 'template<class T> struct D : ns::Base<T> {};', after].join('\n'),
      'A.hpp': base,
      ...(count > 1 ? { 'Other.hpp': base } : {}),
      'Fwd.hpp': '#include "A.hpp"',
    };
    clearCppDependentBases();
    try {
      const parsed = Object.entries(files).map(([file, source]) => {
        const result = extractParsedFile(cppProvider, source, file);
        if (!result) throw new Error(file);
        cppScopeResolver.populateOwners(result);
        return result;
      });
      const imports = populateCppIncludedUsingClaims(parsed, (_, edge) => edge.targetRaw);
      populateCppDependentBases(parsed, imports);
      const defs = parsed.flatMap((file) =>
        file.localDefs.filter((def) => def.ownerId !== def.nodeId),
      );
      const owner = defs.find((def) => def.qualifiedName === 'D');
      if (!owner) throw new Error('Missing derived class');
      const bases = defs.filter((def) => def.qualifiedName === 'Base');
      expect(bases).toHaveLength(count);
      expect(
        bases
          .filter((def) => !cppUnresolvedQualifiedBase(owner, 'Base', def.nodeId))
          .map((def) => def.filePath),
      ).toEqual(expected ? [expected] : []);
    } finally {
      clearCppDependentBases();
    }
  });

  it('replays conditional friends on their lexical owner with definitions in source order', () => {
    const file = 'conditional-friends.cpp';
    const source = `
      #define FLAG 0
      namespace N {
        class Host {
        #if FLAG
          friend class Disabled;
        #elif defined(FLAG)
          friend class Client;
          class Inner { friend class Peer; };
        #endif
        };
      }
      #undef FLAG // disabled
      class Next {
      #ifdef FLAG
        friend class Old;
      #elif (0U)
        friend class Dead;
      #else
        friend class Current;
      #endif
      #if BUILD_OPTION
        friend class Optional;
      #endif
      };
      #define USE(x) 1
      class Last {
      #if USE
        friend class Bare;
      #elif defined(USE)
        friend class Defined;
      #endif
      };
    `;
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('missing conditional friends');
    const snapshot = structuredClone(collectCppCaptureSideChannel(file));
    clearCppMemberLookupState();
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: snapshot });
    const friends = collectCppMemberLookupSideChannel(file).classFriends;
    expect(
      friends?.map(({ childQualifiedName, target }) => [childQualifiedName, target]).sort(),
    ).toEqual([
      ['Last', 'Defined'],
      ['N.Host', 'N::Client'],
      ['N.Host.Inner', 'Peer'],
      ['Next', 'Current'],
      ['Next', 'Optional'],
    ]);
  });

  it('replays class friendships even when no other facts are present', () => {
    const file = 'friends.cpp';
    const source = `
      #include "Auditor.hpp"
      namespace N {
        class Host { friend struct Peer; friend struct N::Auditor; };
      }
    `;
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('missing class friendship fixture');
    const snapshot = JSON.parse(JSON.stringify(collectCppCaptureSideChannel(file)));
    const classFriends = [
      { childName: 'Host', childQualifiedName: 'N.Host', target: 'N::Peer' },
      { childName: 'Host', childQualifiedName: 'N.Host', target: 'N::Auditor', relative: true },
    ];
    expect(snapshot).toEqual({
      kind: 'cpp',
      adl: { argInfoBySite: [], noAdlSites: [] },
      inlineNamespaceRanges: [],
      fileLocal: { fileLocalNames: [], anonymousNamespaceRanges: [] },
      twoPhase: { dependentBases: [], dependentPackBaseClasses: [] },
      memberLookup: { baseEdges: [], memberUsings: [], classFriends },
      usingDeclarations: [],
    });
    clearCppMemberLookupState();
    for (const [index, field] of [
      [0, 'target'],
      [1, 'relative'],
      [1, 'member'],
    ] as const) {
      applyCppCaptureSideChannel({ ...parsed, captureSideChannel: snapshot });
      expect(collectCppMemberLookupSideChannel(file).classFriends, field).toEqual(classFriends);
      const malformed = structuredClone(snapshot);
      malformed.memberLookup.classFriends[index][field] = 1;
      applyCppCaptureSideChannel({ ...parsed, captureSideChannel: malformed });
      expect(collectCppMemberLookupSideChannel(file).classFriends, field).toBeUndefined();
    }
  });

  it('preserves access on member using-declarations through a worker round trip', () => {
    const file = 'access.cpp';
    const source = 'class D : public B { using B::a; protected: using B::b; public: using B::c; };';
    extractParsedFile(cppProvider, source, file);
    const snapshot = JSON.parse(JSON.stringify(collectCppMemberLookupSideChannel(file)));
    clearCppMemberLookupState();
    applyCppMemberLookupSideChannel(file, snapshot);
    const { memberUsings } = collectCppMemberLookupSideChannel(file);
    expect(memberUsings.map((entry) => [entry.memberName, entry.visibility])).toEqual([
      ['a', 'private'],
      ['b', 'protected'],
      ['c', undefined],
    ]);
    snapshot.memberUsings[0].visibility = 'bogus';
    applyCppMemberLookupSideChannel(file, snapshot);
    expect(collectCppMemberLookupSideChannel(file).memberUsings).toHaveLength(0);
  });

  it('preserves arrow syntax before an alias from a header is bound', () => {
    const file = 'pointer.cpp';
    const source =
      'void f(Ptr p, Ref r) { const auto c = make(); p->read(); r.read(); c->read(); make()->read(); }';
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('Missing C++ captures');
    const payload = JSON.parse(JSON.stringify(collectCppCaptureSideChannel(file)));
    clearCppMemberLookupState();
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: payload });
    const calls = parsed.referenceSites.filter((site) => site.kind === 'call');
    expect(
      calls
        .filter((site) => site.callForm === 'member')
        .map((site) => [
          site.explicitReceiver?.name,
          cppReceiverUsesArrow(file, site),
          cppArrowObject(file, site),
        ]),
    ).toEqual([
      ['p', true, 'none'],
      ['r', false, undefined],
      ['c', true, 'const'],
      ['make()', true, 'result'],
    ]);
  });

  it('replays the kind and slot of each factory template parameter, including a pack', () => {
    const file = 'factory.cpp';
    const source = `template<class T, int N = 0>
T make();
template<class T>
T* build() { return nullptr; }
template<class... Ts>
int many();
template<class T>
auto deduced() { return T{}; }`;
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('Missing C++ factory captures');
    const snapshot = structuredClone(collectCppCaptureSideChannel(file));
    clearCppMemberLookupState();
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: snapshot });
    expect(cppTypeNameAt(file, { startLine: 2, startCol: 0 })).toMatchObject({
      name: 'make',
      parameterKinds: ['type', 'value'],
      parameterSlots: [{ name: 'T' }, { name: 'N', defaultType: '0' }],
    });
    expect(cppTypeNameAt(file, { startLine: 4, startCol: 0 })).toMatchObject({
      name: 'build',
      parameterKinds: ['type'],
      parameterSlots: [{ name: 'T' }],
    });
    expect(cppTypeNameAt(file, { startLine: 6, startCol: 0 })).toMatchObject({
      name: 'many',
      parameterKinds: ['type'],
      parameterSlots: [{ name: 'Ts', pack: true }],
    });
    expect(cppTypeNameAt(file, { startLine: 8, startCol: 0 })).toMatchObject({
      name: 'deduced',
      deducedReturn: 'T',
    });
  });

  it('replays constants and conversion function templates after a worker transfer', () => {
    const file = 'constants.cpp';
    const source = `constexpr int one = 1;
const long wide = 4;
constexpr int computed = one + 1;
enum Color { Red, Green = 5, Blue };
struct Any { template<class T> operator T() const; };`;
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('Missing C++ captures');
    const payload = JSON.parse(JSON.stringify(collectCppCaptureSideChannel(file)));
    clearCppMemberLookupState();
    expect(cppConversionTemplateOwners(file)).toEqual([]);
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: payload });

    expect(cppConversionTemplateOwners(file)).toEqual(['Any']);
    const values = ['one', 'wide', 'computed', 'Red', 'Green', 'Blue'].map((name) => {
      const def = parsed.localDefs.find((candidate) => candidate.qualifiedName === name);
      return def && cppConstantArgument(def)?.replace(def.nodeId, name).replace('\0', ' ');
    });
    const color = 'enum:constants.cpp:4:0';
    expect(values).toEqual(['1', '4l', '?=computed', `0 ${color}`, `5 ${color}`, `6 ${color}`]);
  });

  it.each([
    { startLine: 1 },
    { startLine: 1, startCol: 0, value: 4 },
    { startLine: 1, startCol: 0, member: true },
    { startLine: 1, startCol: 0, scoped: 'yes' },
  ])('discards a malformed constant from the parse worker (%#)', (constant) => {
    const file = 'broken-constant.cpp';
    const facts = { baseEdges: [], memberUsings: [], typeNames: [] };
    applyCppMemberLookupSideChannel(file, {
      ...facts,
      constants: [constant],
    } as unknown as CppMemberLookupSideChannel);
    expect(collectCppMemberLookupSideChannel(file).constants).toBeUndefined();
  });

  it('replays sparse type names and invalidates positions when the file changes', () => {
    const file = 'types.cpp';
    const at = (startLine: number) => ({ startLine, startCol: 0 });
    const source = [
      'struct Forward;',
      'namespace api::detail {}',
      'template<class>',
      'using Fixed = Forward;',
      'template<class T>',
      'using Dependent = T;',
      'typedef const Forward ReadOnly;',
      'typedef const volatile Forward Shared;',
      'template<int /* value */, class = void>',
      'using Mixed = Forward;',
      'template<int N = 1>',
      'using Defaulted = Forward;',
      'template<class T, int>',
      'using DependentMixed = T;',
      'template<int... Ns>',
      'using Pack = Forward;',
      'template<class T = Forward>',
      'using DependentDefault = T;',
      'typedef const struct { int id; } Frozen, Twin;',
      'typedef volatile union { int bits; } Status;',
      'template<class T, auto N = 2>',
      'struct Primary {};',
      'template<>',
      'struct Primary<int>;',
      'template<class T>',
      'struct Primary<T*, 2> {};',
      'template<>',
      'struct api::Box<double> {};',
      'template<class T>',
      'using View = Primary<T*>;',
      'template<unsigned int N>',
      'using Number = Primary<int, N>;',
      'template<class T>',
      'using Same = Primary<int>;',
      'template<api::Size N, auto M = N>',
      'struct Sized {};',
      'template<api::Size, class T, void (*F)(int n) = nullptr, class U = T>',
      'using Selected = U;',
      'template<api::Size, class T, class U = T>',
      'struct Positional {};',
      'template<>',
      'struct Primary<constInt> {};',
      'template<>',
      'struct Primary<const Int> {};',
      'template<>',
      'struct Primary<Outer<unsigned int>::X> {};',
    ].join('\n');
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('Missing C++ captures');
    const transferred = structuredClone({
      ...parsed,
      captureSideChannel: collectCppCaptureSideChannel(file),
    });
    clearCppMemberLookupState();
    applyCppCaptureSideChannel(transferred);
    expect(cppTypeNameAt(file, at(1))?.name).toBe('Forward');
    expect(cppTypeNameAt(file, at(2))?.name).toBe('api.detail');
    expect(cppTypeNameAt(file, at(4))?.templateArity).toBe(1);
    // A dependent alias can be substituted in a base argument without
    // being a fixed-target alias usable for direct member lookup.
    expect(cppTypeNameAt(file, at(6))).toMatchObject({
      name: 'Dependent',
      parameterKinds: ['type'],
    });
    expect(cppTypeNameAt(file, at(6))?.templateArity).toBeUndefined();
    // Typedef qualifiers travel with each definition, including worker replay.
    expect(cppTypeNameAt(file, at(7))).toBeUndefined();
    expect(cppTypeNameAt(file, at(8))).toBeUndefined();
    const declared = new Map(
      transferred.localDefs.map((def) => [def.qualifiedName, def.declaredType]),
    );
    expect(declared.get('ReadOnly')).toBe('const Forward');
    expect(declared.get('Shared')).toBe('const volatile Forward');
    expect(declared.get('Frozen')).toBe('const Frozen');
    expect(declared.get('Twin')).toBe('const Frozen');
    expect(declared.get('Status')).toBe('volatile Status');
    expect(cppTypeNameAt(file, at(10))).toMatchObject({
      templateArity: 2,
      requiredTemplateArity: 1,
      parameterKinds: ['value', 'type'],
    });
    expect(cppTypeNameAt(file, at(12))).toMatchObject({
      templateArity: 1,
      requiredTemplateArity: 0,
      parameterKinds: ['value'],
    });
    expect(cppTypeNameAt(file, at(14))).toMatchObject({
      name: 'DependentMixed',
      parameterKinds: ['type', 'value'],
    });
    expect(cppTypeNameAt(file, at(14))?.templateArity).toBeUndefined();
    expect(cppTypeNameAt(file, at(16))).toBeUndefined();
    expect(cppTypeNameAt(file, at(18))).toMatchObject({
      name: 'DependentDefault',
      parameterKinds: ['type'],
    });
    expect(cppTypeNameAt(file, at(18))?.templateArity).toBeUndefined();
    const dependent = transferred.localDefs.find((def) => def.qualifiedName === 'DependentDefault');
    expect(dependent?.typeParameters).toMatchObject([{ name: 'T', defaultType: 'Forward' }]);
    expect(cppTypeNameAt(file, at(22))).toMatchObject({
      name: 'Primary',
      templateArity: 2,
      requiredTemplateArity: 1,
      parameterKinds: ['type', 'auto'],
    });
    for (const line of [24, 26]) {
      expect(cppTypeNameAt(file, at(line))).toMatchObject({
        name: 'Primary',
        specialization: true,
      });
    }
    expect(cppTypeNameAt(file, at(28))).toMatchObject({ name: 'api.Box', specialization: true });
    expect(cppTypeNameAt(file, at(24))?.specializationArguments).toBeUndefined();
    expect(cppTypeNameAt(file, at(42))?.specializationArguments).toBe('<constInt>');
    expect(cppTypeNameAt(file, at(44))?.specializationArguments).toBe('<const Int>');
    expect(cppTypeNameAt(file, at(46))?.specializationArguments).toBe('<Outer<unsigned int>::X>');
    expect(cppTypeNameAt(file, at(30))?.parameterKinds).toEqual(['type']);
    expect(cppTypeNameAt(file, at(30))?.templateArity).toBeUndefined();
    expect(cppTypeNameAt(file, at(32))?.parameterKinds).toEqual(['unsigned']);
    expect(cppTypeNameAt(file, at(32))?.templateArity).toBeUndefined();
    expect(cppTypeNameAt(file, at(34))?.templateArity).toBe(1);
    expect(cppTypeNameAt(file, at(36))?.parameterKinds).toEqual([
      { typeName: 'api::Size' },
      'auto',
    ]);
    expect(cppTypeNameAt(file, at(38))?.parameterSlots).toEqual([
      {},
      { name: 'T' },
      { name: 'F', defaultType: 'nullptr' },
      { name: 'U', defaultType: 'T' },
    ]);
    expect(cppTypeNameAt(file, at(32))?.parameterSlots).toBeUndefined();
    expect(cppTypeNameAt(file, at(36))?.parameterSlots).toBeUndefined();
    expect(cppTypeNameAt(file, at(40))?.parameterSlots).toEqual([
      {},
      { name: 'T' },
      { name: 'U', defaultType: 'T' },
    ]);
    extractParsedFile(cppProvider, 'struct Changed;', file);
    expect(cppTypeNameAt(file, at(1))?.name).toBe('Changed');
    expect(cppTypeNameAt(file, at(2))).toBeUndefined();
    extractParsedFile(cppProvider, 'struct Empty {};', file);
    expect(cppTypeNameAt(file, at(1))).toBeUndefined();
  });

  it.each([
    [null],
    [{ name: 'X', startLine: 0, startCol: 0 }],
    [{ name: 'X', startLine: 1, startCol: 0, specialization: 'true' }],
    [{ name: 'X', startLine: 1, startCol: 0, deducedReturn: true }],
    [{ name: 'X', startLine: 1, startCol: 0, specialization: true, specializationArguments: 2 }],
    [{ name: 'X', startLine: 1, startCol: 0, specializationArguments: '<constInt>' }],
    [{ name: 'X', startLine: 1, startCol: -1 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: '1' }],
    [{ name: 'X', startLine: 1, startCol: 0, requiredTemplateArity: 0 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, requiredTemplateArity: -1 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, requiredTemplateArity: 1 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 2, requiredTemplateArity: 3 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, parameterKinds: ['bad'] }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, parameterKinds: [{ typeName: 1 }] }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 2, parameterKinds: ['value'] }],
    [{ name: 'X', startLine: 1, startCol: 0, returnGuard: null }],
    [{ name: 'X', startLine: 1, startCol: 0, returnGuard: { kind: 'atomic', name: 'X' } }],
    [{ name: 'X', startLine: 1, startCol: 0, returnGuard: { kind: 'not', child: {} } }],
    [{ name: 'X', startLine: 1, startCol: 0, returnGuard: { kind: 'and', children: [1] } }],
    [{ name: 'X', startLine: 1, startCol: 0, parameterKinds: ['type'], parameterSlots: [] }],
    [{ name: 'X', startLine: 1, startCol: 0, parameterKinds: ['type'], parameterSlots: [null] }],
    [
      {
        name: 'X',
        startLine: 1,
        startCol: 0,
        parameterKinds: ['type'],
        parameterSlots: [{ name: 0 }],
      },
    ],
    [
      {
        name: 'X',
        startLine: 1,
        startCol: 0,
        parameterKinds: ['type'],
        parameterSlots: [{ defaultType: false }],
      },
    ],
    [
      {
        name: 'X',
        startLine: 1,
        startCol: 0,
        parameterKinds: ['type'],
        parameterSlots: [{ defaultType: 'T', defaultPosition: { startLine: 0, startCol: 0 } }],
      },
    ],
    [{ name: null, startLine: 1, startCol: 0 }],
  ])('discards invalid type name evidence (%#)', (record) => {
    const file = 'invalid.cpp';
    extractParsedFile(cppProvider, 'class Original;', file);
    const at = { startLine: 1, startCol: 0 };
    expect(cppTypeNameAt(file, at)?.name).toBe('Original');
    applyCppMemberLookupSideChannel(file, {
      baseEdges: [],
      memberUsings: [],
      typeNames: [record],
    } as unknown as CppMemberLookupSideChannel);
    expect(cppTypeNameAt(file, at)).toBeUndefined();
    expect(collectCppMemberLookupSideChannel(file).typeNames).toBeUndefined();
  });

  it.each([
    { usingDeclarations: 'helpers' },
    { usingDeclarations: [null] },
    { usingDeclarations: [{ namespace: 'helpers', name: 'work', range: null }] },
  ])(
    'ignores malformed namespace using records during include resolution (%#)',
    ({ usingDeclarations }) => {
      const parsed = extractParsedFile(
        cppProvider,
        'namespace helpers { void work() {} } using helpers::work;',
        'using-record.h',
      )!;
      const restored = { ...parsed, captureSideChannel: { kind: 'cpp', usingDeclarations } };
      expect(() => populateCppIncludedUsingClaims([restored], () => null)).not.toThrow();
    },
  );

  it.each([
    null,
    { baseEdges: [null], memberUsings: [] },
    {
      baseEdges: [{ childName: 'D', baseName: 'B', isVirtual: false, templateArguments: 1 }],
      memberUsings: [],
    },
    {
      baseEdges: [{ childName: 'D', baseName: 'B', isVirtual: false, isPublic: 'true' }],
      memberUsings: [],
    },
    { baseEdges: [{ childName: 'D', baseName: 'B', isVirtual: 1 }], memberUsings: [] },
    {
      baseEdges: [
        { childName: 'D', baseName: 'B', isVirtual: false, isPublic: true, isProtected: true },
      ],
      memberUsings: [],
    },
    { baseEdges: [], memberUsings: [{ childName: 'D', baseName: 'B', memberName: 1 }] },
    {
      baseEdges: [],
      memberUsings: [
        {
          childName: 'D',
          baseName: 'B',
          memberName: 'run',
          position: { startLine: 0, startCol: 1 },
        },
      ],
    },
  ])('discards malformed worker inheritance evidence (%#)', (payload) => {
    const file = 'broken-hierarchy.cpp';
    const parsed = extractParsedFile(cppProvider, 'struct B {}; struct D : B {};', file)!;
    expect(collectCppMemberLookupSideChannel(file).baseEdges).toHaveLength(1);
    applyCppCaptureSideChannel({
      ...parsed,
      captureSideChannel: { kind: 'cpp', memberLookup: payload },
    });
    expect(collectCppMemberLookupSideChannel(file)).toEqual({ baseEdges: [], memberUsings: [] });
  });

  it('preserves template arguments on each resolved base through worker transfer', () => {
    const file = 'specializations.cpp';
    const source = `struct D : api::Base< int >, Other<>, Plain,
      Letters< ' ', /* delimiter */ ',' >, Text< sizeof("a ::  b") >,
      Raw< sizeof(R"tag(a"  b)tag") > {};`;
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('missing template base fixture');
    const copy = structuredClone({
      ...parsed,
      captureSideChannel: collectCppCaptureSideChannel(file),
    });
    clearCppMemberLookupState();
    applyCppCaptureSideChannel(copy);
    expect(
      copy.referenceSites
        .filter((site) => site.kind === 'inherits' && ['Other', 'Plain'].includes(site.name))
        .map((site) => [site.name, site.typeArguments]),
    ).toEqual([
      ['Other', []],
      ['Plain', undefined],
    ]);
    const { baseEdges } = collectCppMemberLookupSideChannel(file);
    expect(baseEdges.map((edge) => [edge.baseName, edge.templateArguments])).toEqual([
      ['Base', '<int>'],
      ['Other', '<>'],
      ['Plain', undefined],
      ['Letters', "<' ',','>"],
      ['Text', '<sizeof("a ::  b")>'],
      ['Raw', '<sizeof(R"tag(a"  b)tag")>'],
    ]);
  });

  it('preserves qualified base identities through a worker-style JSON round trip', () => {
    const snapshot: CppMemberLookupSideChannel = {
      baseEdges: [
        {
          childName: 'Derived',
          childQualifiedName: 'app.Derived',
          baseName: 'Base',
          baseQualifiedName: 'detail.Base',
          isVirtual: true,
        },
      ],
      memberUsings: [
        {
          childName: 'Derived',
          childQualifiedName: 'app.Derived',
          baseName: 'Base',
          baseQualifiedName: 'detail.Base',
          memberName: 'select',
          position: { startLine: 7, startCol: 2 },
        },
      ],
    };
    const throughWorker = JSON.parse(JSON.stringify(snapshot)) as CppMemberLookupSideChannel;

    applyCppMemberLookupSideChannel('main.cpp', throughWorker);

    expect(collectCppMemberLookupSideChannel('main.cpp')).toEqual(snapshot);
  });

  it('retains namespace using positions while keeping inline-method facts out of member using', () => {
    const parsed = extractParsedFile(
      cppProvider,
      `struct Derived : Base {
  using Base::run;
  void call() { using helpers::work; work(); }
};`,
      'main.cpp',
    );
    const snapshot = JSON.parse(
      JSON.stringify(collectCppCaptureSideChannel('main.cpp')),
    ) as CppCaptureSideChannel;
    expect(snapshot.memberLookup.memberUsings.map((using) => using.memberName)).toEqual(['run']);
    expect(snapshot.memberLookup.memberUsings[0].position).toEqual({ startLine: 2, startCol: 2 });
    expect(snapshot.usingDeclarations).toEqual([
      {
        namespace: 'helpers',
        name: 'work',
        range: { startLine: 3, startCol: 16, endLine: 3, endCol: 36 },
      },
    ]);
    expect(parsed?.parsedImports).toEqual([]);
  });
});
