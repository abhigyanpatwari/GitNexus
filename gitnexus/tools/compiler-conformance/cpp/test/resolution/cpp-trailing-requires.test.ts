import {
  describe,
  expect,
  it,
  getNodesByLabelFull,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';

// A C++20 trailing requires-clause (#1897), written after the parameters instead of
// after the template header. It is part of a declaration's identity and is not evaluated.
// Checked with g++ and clang++ (-std=c++20 -O0): pair() runs line 4, member() line 10,
// and both callers of only() run line 12.
const source = `#include <cstddef>
#include <type_traits>
int mark() { return 2; }
template<class T> int process(T) requires std::is_integral_v<T> { return 1; }
template<class T> int process(T) requires std::is_floating_point_v<T> { return mark(); }
template<class T> struct Crate {
  int put(T) requires std::is_floating_point_v<T>;
  int put(T) requires std::is_integral_v<T>;
};
template<class T> int Crate<T>::put(T) requires std::is_floating_point_v<T> { return 1; }
template<class T> int Crate<T>::put(T) requires std::is_integral_v<T> { return 2; }
template<class T> int only(T) requires std::is_integral_v<T> { return 3; }
int pair() { return process(42); }
int member() { Crate<double> crate; return crate.put(1); }
int wideLong(long n) { return only(n); }
int wideSize(std::size_t n) { return only(n); }
template<class T> int sized(T) { return 0; }
template<class T> int sized(T) requires (sizeof(T) > 0) { return mark(); }
template<class T> int sized(T) requires (sizeof(T) > sizeof(int)) { return 2; }
template<class T> int mixed(T) requires (std::is_integral_v<T> && (sizeof(T) == sizeof(int))) { return 1; }
template<class T> int mixed(T) requires (std::is_integral_v<T> && (sizeof(T) != sizeof(int))) { return mark(); }
int pickSize() { return sized(42); }
int pickMixed() { return mixed(42); }
namespace alpha { template<class T> constexpr bool enabled_v = std::is_integral_v<T>; }
namespace beta { template<class T> constexpr bool enabled_v = std::is_floating_point_v<T>; }
template<class T> int enabled(T) requires alpha::enabled_v<T> { return 1; }
template<class T> int enabled(T) requires beta::enabled_v<T> { return mark(); }
int pickEnabled() { return enabled(42); }`;

describe('C++ trailing requires-clause', () => {
  const fixture = useFixture('cpp-trailing-requires', { 'case.cpp': source });

  // One-based line of a declaration; NaN, which equals no expected line, when it has none.
  const line = (startLine: number | undefined) => (startLine ?? Number.NaN) + 1;

  const linesOf = (label: 'Function' | 'Method', name: string) =>
    getNodesByLabelFull(fixture(), label)
      .filter((node) => node.name === name)
      .map((node) => line(node.properties.startLine))
      .sort((left, right) => left - right);

  // Lines of the callers named `caller` and of the callees named `callee`, one pair per edge.
  const calls = (caller: string, callee: string) => {
    const result = fixture();
    const lineOf = (id: string) => line(result.graph.getNode(id)?.properties.startLine);
    return getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === callee)
      .map((edge) => [lineOf(edge.rel.sourceId), lineOf(edge.rel.targetId)]);
  };

  it('keeps overloads that differ only by the clause as separate symbols', () => {
    expect(linesOf('Function', 'process')).toEqual([4, 5]);
    // The two declarations in the class, then their definitions outside it.
    expect(linesOf('Method', 'put')).toEqual([7, 8, 10, 11]);
  });

  it('attributes a call to the overload it is written in', () => {
    expect(calls('process', 'mark')).toEqual([[5, 3]]);
  });

  it('keeps unsupported predicates distinct from each other and an unconstrained overload', () => {
    expect(linesOf('Function', 'sized')).toEqual([17, 18, 19]);
    expect(calls('sized', 'mark')).toEqual([[18, 3]]);
    expect(linesOf('Function', 'mixed')).toEqual([20, 21]);
    expect(calls('mixed', 'mark')).toEqual([[21, 3]]);
  });

  it('distinguishes predicates with a common name in different namespaces', () => {
    expect(linesOf('Function', 'enabled')).toEqual([26, 27]);
    expect(calls('enabled', 'mark')).toEqual([[27, 3]]);
    expect(calls('pickEnabled', 'enabled')).toEqual([]);
  });

  it('leaves overload selection unresolved when predicates need evaluation', () => {
    expect(calls('pickSize', 'sized')).toEqual([]);
    expect(calls('pickMixed', 'mixed')).toEqual([]);
  });

  it.each([
    ['pair', 'process'],
    ['member', 'put'],
  ])('records no edge for %s rather than guessing between the two %s', (caller, callee) => {
    expect(calls(caller, callee)).toEqual([]);
  });

  // An argument of a type the predicates do not classify must not cost the only candidate.
  it.each([
    ['wideLong', 15],
    ['wideSize', 16],
  ])('keeps the edge from %s to the single template', (caller, from) => {
    expect(calls(caller, 'only')).toEqual([[from, 12]]);
  });
});
