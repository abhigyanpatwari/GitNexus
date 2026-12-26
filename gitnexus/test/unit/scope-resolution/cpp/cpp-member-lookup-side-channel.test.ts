import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyCppMemberLookupSideChannel,
  clearCppMemberLookupState,
  collectCppMemberLookupSideChannel,
  cppTypeNameAt,
  type CppMemberLookupSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/member-lookup.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import { clearCppDependentBases } from '../../../../src/core/ingestion/languages/cpp/two-phase-lookup.js';
import { populateCppIncludedUsingClaims } from '../../../../src/core/ingestion/languages/cpp/using-bindings.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  applyCppCaptureSideChannel,
  collectCppCaptureSideChannel,
  type CppCaptureSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/capture-side-channel.js';

import {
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

  it('replays class friendships even when no other facts are present', () => {
    const file = 'friends.cpp';
    const source = `
      #include "Auditor.hpp"
      namespace N {
        class Host { friend struct Peer; friend struct N::Auditor; };
      }
    `;
    const parsed = extractParsedFile(cppProvider, source, file)!;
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
    const source = 'void f(Ptr p, Ref r) { p->read(); r.read(); }';
    const parsed = extractParsedFile(cppProvider, source, file);
    if (!parsed) throw new Error('Missing C++ captures');
    const payload = JSON.parse(JSON.stringify(collectCppCaptureSideChannel(file)));
    clearCppMemberLookupState();
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: payload });
    const calls = parsed.referenceSites.filter((site) => site.kind === 'call');
    expect(
      calls.map((site) => [site.explicitReceiver?.name, cppReceiverUsesArrow(file, site)]),
    ).toEqual([
      ['p', true],
      ['r', false],
    ]);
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
    expect(cppTypeNameAt(file, at(6))).toBeUndefined();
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
    expect(cppTypeNameAt(file, at(14))).toBeUndefined();
    expect(cppTypeNameAt(file, at(16))).toBeUndefined();
    expect(cppTypeNameAt(file, at(18))).toBeUndefined();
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
    [{ name: 'X', startLine: 1, startCol: -1 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: '1' }],
    [{ name: 'X', startLine: 1, startCol: 0, requiredTemplateArity: 0 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, requiredTemplateArity: -1 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 2, requiredTemplateArity: 3 }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 1, parameterKinds: ['bad'] }],
    [{ name: 'X', startLine: 1, startCol: 0, templateArity: 2, parameterKinds: ['value'] }],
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
    const parsed = extractParsedFile(cppProvider, source, file)!;
    const copy = structuredClone({
      ...parsed,
      captureSideChannel: collectCppCaptureSideChannel(file),
    });
    clearCppMemberLookupState();
    applyCppCaptureSideChannel(copy);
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
