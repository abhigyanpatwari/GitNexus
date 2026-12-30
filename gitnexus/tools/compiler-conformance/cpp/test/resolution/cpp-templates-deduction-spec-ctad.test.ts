/**
 * End-to-end integration tests for C++ template argument deduction (B1),
 * partial/explicit specialization selection (B2), and CTAD / deduction guides
 * (B6) across header boundaries and worker-pool serialization (#1896).
 */
import { beforeAll, describe, expect, it } from '../../../support/fixtures.js';
import path from 'path';
import {
  FIXTURES,
  getRelationships,
  runPipelineFromRepo,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';

describe('C++ template deduction, specialization selection & CTAD (#1896)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'cpp-templates-deduction-spec-ctad'),
      () => {},
      { workerPoolSize: 2 },
    );
  }, 60000);

  const callsFrom = (caller: string): Array<{ target: string; line: number; targetId: string }> =>
    getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => ({
        target: edge.target,
        line: Number(result.graph.getNode(edge.rel.targetId)?.properties.startLine ?? -1),
        targetId: edge.rel.targetId,
      }))
      .sort((a, b) => a.line - b.line || a.target.localeCompare(b.target));

  // ── B1: One-level template argument deduction ─────────────────────────────

  it('deduces T one level from std::vector<int> and const std::vector<double>&', () => {
    expect(callsFrom('positiveVecIntegral').map((c) => [c.target, c.line])).toEqual([
      ['consumeVec', 8],
    ]);
    expect(callsFrom('positiveVecFloating').map((c) => [c.target, c.line])).toEqual([
      ['consumeConstRefVec', 19],
    ]);
  });

  it('does not misclassify std::vector<int*> as integral or floating-point', () => {
    expect(callsFrom('negativeVecPointerElement')).toEqual([]);
  });

  it('peels pointer parameters for const T* overloads', () => {
    expect(callsFrom('positivePointerPeel').map((c) => [c.target, c.line])).toEqual([
      ['consumePtr', 22],
      ['consumePtr', 25],
    ]);
  });

  it('keeps multi-occurrence template parameters unknown so tied constrained overloads suppress', () => {
    expect(callsFrom('negativeMultiOccurrence')).toEqual([]);
    expect(callsFrom('negativeMultiPair')).toEqual([]);
  });

  // ── B2: Partial & explicit specialization selection ───────────────────────

  it('selects partial specialization S<T*>, orders S<const T*> ahead of S<T*>, and prefers explicit S<void*>', () => {
    expect(callsFrom('positivePartialSpecPointer').map((c) => c.target)).toEqual(['ptrSpecHit']);
    expect(callsFrom('positivePartialOrderConstPointer').map((c) => c.target)).toEqual([
      'constPtrSpecHit',
    ]);
    expect(callsFrom('positiveExplicitBeatsPartial').map((c) => c.target)).toEqual([
      'voidPtrExplicitHit',
    ]);
    expect(callsFrom('positivePrimaryUnmatched').map((c) => c.target)).toEqual(['primaryHit']);
  });

  it('leaves incomparable partial specializations unresolved, including qualified spellings', () => {
    expect(callsFrom('negativeAmbiguousPartialSpecFallback')).toEqual([]);
    expect(callsFrom('negativeAmbiguousQualified')).toEqual([]);
    expect(callsFrom('positiveQualifiedPrimary').map((c) => c.target)).toEqual([
      'choicePrimaryHit',
    ]);
  });

  it('selects namespace-qualified partial specialization ns::Holder<T*>', () => {
    expect(callsFrom('positiveQualifiedPartialSpec').map((c) => c.target)).toEqual([
      'nsPtrSpecHit',
    ]);
  });

  it('checks the arguments even when the only qualified definition is a specialization', () => {
    expect(callsFrom('positiveQualifiedExplicit').map((c) => c.target)).toEqual(['booleanOnly']);
    expect(callsFrom('negativeQualifiedExplicit')).toEqual([]);
  });

  // ── B6: CTAD & user-defined deduction guides ──────────────────────────────

  it('attaches deduced template arguments from CTAD literals, pointer args, and user deduction guides', () => {
    expect(callsFrom('positiveCtadLiteralInt').map((c) => c.target)).toEqual(['boxIntSpecHit']);
    expect(callsFrom('positiveCtadHexInt').map((c) => c.target)).toEqual(['boxIntSpecHit']);
    expect(callsFrom('positiveCtadAutoPointer').map((c) => c.target)).toEqual(['boxPtrSpecHit']);
    expect(callsFrom('positiveCtadDeductionGuide').map((c) => c.target)).toEqual([
      'boxGuideSpecHit',
    ]);
  });

  it('propagates CTAD std::vector element type into one-level template argument deduction', () => {
    expect(callsFrom('positiveCtadVectorFeedsDeduction').map((c) => [c.target, c.line])).toEqual([
      ['consumeVec', 8],
    ]);
  });

  it('falls back to primary template on unknown CTAD argument and leaves non-template classes untouched', () => {
    expect(
      callsFrom('negativeCtadUnknownArgFallback')
        .map((c) => c.target)
        .sort(),
    ).toEqual(['boxPrimaryHit', 'opaqueSource']);
    expect(callsFrom('negativeNonTemplateClassUntouched').map((c) => c.target)).toEqual([
      'plainHit',
    ]);
  });
});

describe('C++ deduction guides across a header boundary', () => {
  const app = useFixture(
    'cpp-overlapping-guides',
    {
      'Guides.h': `#pragma once
template<class T> struct Box { Box(T); };
template<> struct Box<int> { Box(int); void boxHit(); };
Box(int) -> Box<int>;
Box(const int&) -> Box<int>;

template<class T> struct Pair { Pair(T); };
template<> struct Pair<int> { Pair(int); void pairHit(); };
template<class U> Pair(U) -> Pair<U>;
template<class V> Pair(const V&) -> Pair<V>;

template<class T> struct Exact { Exact(T); };
template<> struct Exact<int> { Exact(int); void exactHit(); };
Exact(int) -> Exact<int>;
Exact(char) -> Exact<char>;

template<class T> struct Ref { Ref(const int&); };
template<> struct Ref<int> { Ref(const int&); void visit(); };
template<> struct Ref<long> { Ref(const int&); void visit(); };
Ref(const int&) -> Ref<long>;
template<class T> Ref(T&) -> Ref<T>;

namespace boxes {
  template<class T> struct Crate { Crate(); };
  template<> struct Crate<int> { Crate(); void open(); };
  template<> struct Crate<long> { Crate(); void open(); };
  Crate(void) -> Crate<long>;
}

template<class T> struct Letter { Letter(T); };
template<> struct Letter<wchar_t> { Letter(wchar_t); void read(); };
template<> struct Letter<char> { Letter(char); void read(); };
`,
      'main.cpp': `#include "Guides.h"
void nonTemplate() { Box a{1}; a.boxHit(); }
void withTemplate() { Pair b{1}; b.pairHit(); }
void uniqueGuide() { Exact d{1}; d.exactHit(); }
void mutableValue() { int x = 1; Ref value{x}; value.visit(); }
void constantValue() { const int y = 2; Ref value{y}; value.visit(); }
void copyCrate() { boxes::Crate<int> seed; boxes::Crate value{seed}; value.open(); }
void emptyCrate() { boxes::Crate value{}; value.open(); }
void wideLetter() { Letter value{L'x'}; value.read(); }
void plainLetter() { Letter value{'x'}; value.read(); }
`,
    },
    { workerPoolSize: 2, skipGraphPhases: true },
  );

  function specializationCalls(method: string) {
    const calls = getRelationships(app(), 'CALLS')
      .filter((edge) => edge.target === method)
      .map((edge) => [edge.source, edge.rel.targetId]);
    calls.sort(([left], [right]) => left.localeCompare(right));
    return calls;
  }

  it('links the specialization only when its guide wins uniquely', () => {
    const hits = getRelationships(app(), 'CALLS')
      .filter((edge) => edge.target.endsWith('Hit'))
      .map((edge) => [edge.source, edge.rel.targetId]);
    expect(hits).toEqual([['uniqueGuide', 'Method:Guides.h:Exact<int>.exactHit#0']]);
  });

  it('keeps wide and ordinary character literal deductions distinct across files', () => {
    expect(specializationCalls('read')).toEqual([
      ['plainLetter', 'Method:Guides.h:Letter<char>.read#0'],
      ['wideLetter', 'Method:Guides.h:Letter<wchar_t>.read#0'],
    ]);
  });

  it('keeps zero-argument guides out of copy deduction across files', () => {
    expect(specializationCalls('open')).toEqual([
      ['copyCrate', 'Method:Guides.h:boxes.Crate<int>.open#0'],
      ['emptyCrate', 'Method:Guides.h:boxes.Crate<long>.open#0'],
    ]);
  });

  it('prefers a better reference binding and uses the non-template guide on a tie', () => {
    expect(specializationCalls('visit')).toEqual([
      ['constantValue', 'Method:Guides.h:Ref<long>.visit#0'],
      ['mutableValue', 'Method:Guides.h:Ref<int>.visit#0'],
    ]);
  });
});
