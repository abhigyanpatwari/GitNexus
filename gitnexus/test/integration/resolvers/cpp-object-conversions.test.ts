import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

// The expected declarations match the calls emitted by g++ -std=c++20 -O0.
const source = `struct RefReceiver {
  int choose(int&) && { return 1; }
  int choose(const int&) & { return 2; }
};
int lvalueReceiver(RefReceiver& h, int x) { return h.choose(x); }

struct CvReceiver {
  int chooseCv(int&) { return 1; }
  int chooseCv(const int&) const { return 2; }
};
int constReceiver(const CvReceiver& h, int x) { return h.chooseCv(x); }
int mutableReceiver(CvReceiver& h, int x) { return h.chooseCv(x); }
int pointerReceiver(const CvReceiver* h, int x) { return h->chooseCv(x); }

struct Source { operator int() & { return 1; } };
int accept(int) { return 1; }
int accept(...) { return 2; }
int constSource(const Source& x) { return accept(x); }
int mutableSource(Source& x) { return accept(x); }
int temporarySource() { return accept(Source{}); }

struct RefSource { int value; operator int&() { return value; } };
int takeResult(int&&) { return 1; }
int takeResult(...) { return 2; }
int lvalueResult(RefSource x) { return takeResult(x); }
int takeLvalue(int&) { return 1; }
int takeLvalue(...) { return 2; }
int compatibleResult(RefSource x) { return takeLvalue(x); }

int bind(int&) { return 1; }
int bind(const int&) { return 2; }
int innerBinding(int x) { { const int x = 5; return bind(x); } }
int beforeInnerBinding(int x) { { int result = bind(x); const int x = 5; return result; } }

int widthLong(const long&) { return 1; }
int widthLong(int&&) { return 2; }
int longLiteral() { return widthLong(1L); }
int intLiteral() { return widthLong(1); }
int widthFloat(const float&) { return 1; }
int widthFloat(double&&) { return 2; }
int floatLiteral() { return widthFloat(1.0f); }
int doubleLiteral() { return widthFloat(1.0); }
int signedFloatLiteral() { return widthFloat(-0.5f); }
`;

// g++ -std=c++20 -pedantic-errors rejects this call as ambiguous.
const conflicting = `struct Mixed {
  int mixed(int&) const { return 1; }
  int mixed(const int&) { return 2; }
};
int conflictingRanks(Mixed& h, int x) { return h.mixed(x); }
`;

const sameArguments = `struct SameArguments {
  int use(int&) && { return 1; }
  int use(int&) & { return 2; }
};
int sameArguments(SameArguments& object, int x) { return object.use(x); }
`;

const targets = [
  ['longLiteral', 'widthLong', 'int widthLong(const long&)'],
  ['intLiteral', 'widthLong', 'int widthLong(int&&)'],
  ['floatLiteral', 'widthFloat', 'int widthFloat(const float&)'],
  ['doubleLiteral', 'widthFloat', 'int widthFloat(double&&)'],
  ['signedFloatLiteral', 'widthFloat', 'int widthFloat(const float&)'],
  ['lvalueReceiver', 'choose', 'int choose(const int&) &'],
  ['constReceiver', 'chooseCv', 'int chooseCv(const int&) const'],
  ['mutableReceiver', 'chooseCv', 'int chooseCv(int&)'],
  ['pointerReceiver', 'chooseCv', 'int chooseCv(const int&) const'],
  ['constSource', 'accept', 'int accept(...)'],
  ['mutableSource', 'accept', 'int accept(int)'],
  ['temporarySource', 'accept', 'int accept(...)'],
  ['lvalueResult', 'takeResult', 'int takeResult(...)'],
  ['compatibleResult', 'takeLvalue', 'int takeLvalue(int&)'],
  ['innerBinding', 'bind', 'int bind(const int&)'],
  ['beforeInnerBinding', 'bind', 'int bind(int&)'],
];

describe('C++ overloads with qualified receivers and conversion results', () => {
  const result = useFixture(
    'cpp-object-conversions',
    { 'objects.cpp': source, 'ambiguous.cpp': conflicting, 'same.cpp': sameArguments },
    { skipGraphPhases: true },
  );

  it('keeps competing receiver and argument preferences ambiguous', () => {
    const edges = getRelationships(result(), 'CALLS').filter(
      (edge) => edge.source === 'conflictingRanks' && edge.target === 'mixed',
    );
    expect(edges).toEqual([]);
  });

  it('only links ref-qualified members when the graph represents the selected declaration', () => {
    const pipeline = result();
    const expected = sameArguments.split('\n').findIndex((line) => line.includes('use(int&) & {'));
    const incorrect = getRelationships(pipeline, 'CALLS').filter(
      ({ source, target, rel }) =>
        source === 'sameArguments' &&
        target === 'use' &&
        pipeline.graph.getNode(rel.targetId)?.properties.startLine !== expected,
    );
    expect(incorrect).toEqual([]);
  });

  it.each(targets)(
    '%s calls %s at the compiler-selected declaration',
    (caller, callee, signature) => {
      const pipeline = result();
      const edges = getRelationships(pipeline, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === callee,
      );
      const sourceLines = edges.map(
        ({ rel }) => pipeline.graph.getNode(rel.targetId)?.properties.startLine,
      );
      expect(sourceLines).toEqual([
        source.split('\n').findIndex((line) => line.trim().startsWith(signature)),
      ]);
    },
  );
});
