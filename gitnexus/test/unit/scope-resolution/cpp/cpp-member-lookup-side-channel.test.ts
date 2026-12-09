import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyCppMemberLookupSideChannel,
  clearCppMemberLookupState,
  collectCppMemberLookupSideChannel,
  type CppMemberLookupSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/member-lookup.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import { populateCppIncludedUsingClaims } from '../../../../src/core/ingestion/languages/cpp/using-bindings.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  applyCppCaptureSideChannel,
  collectCppCaptureSideChannel,
  type CppCaptureSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/capture-side-channel.js';

import {
  cppImplicitObjectFacts,
  setCppImplicitObjects,
} from '../../../../src/core/ingestion/languages/cpp/implicit-object.js';

it.each([
  { methods: 'const', receivers: {} },
  { methods: { key: { cv: 42 } }, receivers: {} },
  { methods: {}, receivers: { key: { cv: 'none', category: 'invalid' } } },
  { methods: { key: { cv: 'const', isConversionFunction: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', conditionalExplicit: 'true' } }, receivers: {} },
  { methods: { key: { cv: 'none', restrictedAccess: 'true' } }, receivers: {} },
])('discards malformed implicit object facts from the parse worker', (payload) => {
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

  it.each([
    { usingDeclarations: 'helpers' },
    { usingDeclarations: [null] },
    { usingDeclarations: [{ namespace: 'helpers', name: 'work', range: null }] },
  ])(
    'ignores malformed namespace using records during include resolution',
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
      baseEdges: [{ childName: 'D', baseName: 'B', isVirtual: false, isPublic: 'true' }],
      memberUsings: [],
    },
    { baseEdges: [{ childName: 'D', baseName: 'B', isVirtual: 1 }], memberUsings: [] },
    { baseEdges: [], memberUsings: [{ childName: 'D', baseName: 'B', memberName: 1 }] },
  ])('discards malformed inheritance evidence when restoring a worker record', (payload) => {
    const file = 'broken-hierarchy.cpp';
    const parsed = extractParsedFile(cppProvider, 'struct B {}; struct D : B {};', file)!;
    expect(collectCppMemberLookupSideChannel(file).baseEdges).toHaveLength(1);
    applyCppCaptureSideChannel({
      ...parsed,
      captureSideChannel: { kind: 'cpp', memberLookup: payload },
    });
    expect(collectCppMemberLookupSideChannel(file)).toEqual({ baseEdges: [], memberUsings: [] });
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
