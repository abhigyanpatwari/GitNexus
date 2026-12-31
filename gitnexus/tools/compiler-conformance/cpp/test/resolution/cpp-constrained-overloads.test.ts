import {
  describe,
  expect,
  getNodesByLabelFull,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

const source = `#include <type_traits>
template<class T> concept Number = requires(T x) { x + 1; };
template<class T> concept Small = sizeof(T) <= 4;
template<class T> concept Other = sizeof(T) <= 8;

template<class T> requires requires(T x) { x.draw(); } void draw(T) {}
template<class T> requires requires(T x) { x.save(); } void draw(T) {}
template<class T> requires (Other<T> || Small<T>) int either(T) { return 1; }
template<class U> requires Other<U> int either(U) { return 2; }
template<class T> int tail(T) requires Number<T> { return 1; }
template<class T> int tail(T) requires (Number<T> && Small<T>) { return 2; }
template<class T> requires (Number<T> && Small<T>) int cross(T) { return 1; }
template<class T> requires (Other<T> && Small<T>) int cross(T) { return 2; }
template<class T> requires Number<T> int tier(T) { return 1; }
template<class T> requires Number<T> && Small<T> int tier(T) { return 2; }
template<class T> requires Other<T> int tier(T) { return 3; }
template<class T> requires std::is_fundamental_v<T> int classify(T) { return 1; }
template<class T> requires std::is_compound_v<T> int classify(T) { return 2; }
template<class T> constexpr bool custom_v = true;
template<class T> requires custom_v<T> int guarded(T) { return 1; }
template<class T> requires std::is_scalar_v<T> int guarded(T) { return 2; }

int unionCall() { return either(2); }
int trailingCall() { return tail(2); }
int crossCall() { return cross(2); }
int tierCall() { return tier(2); }
int integerCall() { return classify(2); }
int pointerCall(int* x) { return classify(x); }
int unknownCall() { return guarded(2); }
template<class T> concept Drawable = requires(T t) { t.draw(); };
template<class T> requires Number<T> int render(T) { return 1; }
template<class T> requires Number<T> && Drawable<T> int render(T) { return 2; }
int unknownRequirement() { return render(2); }
struct Large { long long data; };
template<class T> concept Enabled = true;
template<class T> requires Enabled<T> int sized(T) { return 1; }
template<class T> requires Enabled<T> && Small<T> int sized(T) { return 2; }
int unknownLayout(Large x) { return sized(x); }
int referenced(int& n) { return classify(n); }

template<class T> concept Disabled = false;
template<class T> requires (Drawable<T> || Small<T>) int only(T) { return 1; }
template<class T> requires Drawable<T> int only(T) { return 2; }
template<class T> requires (Drawable<T> || Small<T>) int both(T) { return 1; }
template<class T> requires (Drawable<T> && Small<T>) int both(T) { return 2; }
template<class T> requires (Drawable<T> || Small<T>) int common(T) { return 1; }
template<class T> requires ((Drawable<T> || Small<T>) && Enabled<T>) int common(T) { return 2; }
template<class T> requires (Drawable<T> || Small<T>) int unreachable(T) { return 1; }
template<class T> requires ((Drawable<T> && Enabled<T>) || (Small<T> && Disabled<T>))
int unreachable(T) { return 2; }
int checkOnly() { return only(3); }
int checkBoth() { return both(3); }
int checkCommon() { return common(3); }
int checkUnreachable() { return unreachable(3); }
template<class T> concept Integral = std::is_integral_v<T>;
template<class T> requires Enabled<T> int alternative(T) { return 1; }
template<class T> requires Enabled<T> && (Small<T> || Integral<T>) int alternative(T) { return 2; }
int knownTrait(long x) { return alternative(x); }
int unknownSize(long x) { return sized(x); }

namespace gate {
template<class T> concept Enabled = true;
template<class T> concept Drawable = requires(T x) { x.draw(); };
}
template<class T> requires gate::Enabled<T> constexpr int choose(T) { return 1; }
template<class T> requires gate::Enabled<T> && gate::Drawable<T> constexpr int choose(T) { return 2; }
static_assert(choose(3) == 1);
int qualifiedGuard() { return choose(3); }

namespace A { template<class T> concept C = true; }
namespace B { template<class T> concept C = true; }
template<class T> requires (A::C<T> && Enabled<T>) int pick(T) { return 1; }
template<class T> requires B::C<T> int pick(T) { return 2; }
int differentConcepts() { return pick(3); }

template<class T, int N> void mixed(T);
template<class T, long N> void mixed(T);
template<class T, int N> void renamed(T);
template<class U, long N> void renamed(U);
template<int N> void numeric(int);
template<long N> void numeric(int);
void ambiguousValue() { mixed<int, 1>(3); renamed<int, 1>(3); numeric<1>(3); }

struct Renderer {
  template<class T> requires gate::Enabled<T> int paint(T) { return 1; }
  template<class T> requires gate::Enabled<T> && gate::Drawable<T> int paint(T) { return 2; }
};
int qualifiedMember(Renderer& r) { return r.paint(3); }

namespace api {
template<class T> requires std::is_integral_v<T> int store(T) { return 1; }
}
int qualifiedValid() { return api::store(1); }
int qualifiedInvalid() { return api::store(1.5); }`;

describe('C++ associated constraints', () => {
  const fixture = useFixture('cpp-constrained-overloads', { 'choice.cpp': source });
  const lines = source.split('\n');

  function targets(caller: string, name: string) {
    const result = fixture();
    return getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === name)
      .map((edge) => {
        // Graph rows, like tree-sitter startPosition.row, are zero-based.
        const row = result.graph.getNode(edge.rel.targetId)?.properties.startLine;
        return row === undefined ? undefined : lines[row];
      });
  }

  it('preserves distinct requirements without asserting satisfaction', () => {
    const defs = getNodesByLabelFull(fixture(), 'Function').filter((n) => n.name === 'draw');
    expect(defs).toHaveLength(2);
  });

  it('orders named concepts across disjunction and a trailing clause', () => {
    expect(targets('unionCall', 'either')).toEqual([
      expect.stringContaining('int either(U) { return 2;'),
    ]);
    expect(targets('trailingCall', 'tail')).toEqual([
      expect.stringContaining('int tail(T) requires (Number<T> && Small<T>)'),
    ]);
  });

  it('requires a single strict winner against every viable declaration', () => {
    expect(targets('crossCall', 'cross')).toEqual([]);
    expect(targets('tierCall', 'tier')).toEqual([]);
  });

  it('accepts a proven alternative but never assumes a disjunct is satisfied', () => {
    // Only common() has a provable stronger branch. Clang and GCC choose
    // the weaker overload in the other three cases after substituting int.
    expect(targets('checkOnly', 'only')).toEqual([]);
    expect(targets('checkBoth', 'both')).toEqual([]);
    expect(targets('checkUnreachable', 'unreachable')).toEqual([]);
    expect(targets('checkCommon', 'common')).toEqual([
      expect.stringContaining('int common(T) { return 2;'),
    ]);
  });

  it('accepts a proven trait even when the other disjunct depends on ABI width', () => {
    expect(targets('knownTrait', 'alternative')).toEqual([
      expect.stringContaining('int alternative(T) { return 2;'),
    ]);
    expect(targets('unknownSize', 'sized')).toEqual([]);
  });

  it('does not promote a qualified concept without proof that it holds', () => {
    expect(targets('qualifiedGuard', 'choose')).toEqual([]);
    expect(targets('qualifiedMember', 'paint')).toEqual([]);
  });

  it('preserves non-type parameter types when normalizing template names', () => {
    const functions = getNodesByLabelFull(fixture(), 'Function');
    for (const name of ['mixed', 'renamed', 'numeric']) {
      expect(
        functions.filter((fn) => fn.name === name),
        name,
      ).toHaveLength(2);
      expect(targets('ambiguousValue', name)).toEqual([]);
    }
  });

  it('keeps same-named concepts in different namespaces incomparable', () => {
    expect(targets('differentConcepts', 'pick')).toEqual([]);
  });

  it('checks the constraints of a single qualified candidate', () => {
    expect(targets('qualifiedValid', 'store')).toEqual([expect.stringContaining('int store(T)')]);
    expect(targets('qualifiedInvalid', 'store')).toEqual([]);
  });

  it('filters only traits supported by the argument evidence', () => {
    const scalar = expect.stringContaining('is_fundamental_v<T> int classify');
    expect(targets('integerCall', 'classify')).toEqual([scalar]);
    expect(targets('referenced', 'classify')).toEqual([scalar]);
    expect(targets('pointerCall', 'classify')).toEqual([
      expect.stringContaining('is_compound_v<T> int classify'),
    ]);
    expect(targets('unknownCall', 'guarded')).toEqual([]);
    expect(targets('unknownRequirement', 'render')).toEqual([]);
    expect(targets('unknownLayout', 'sized')).toEqual([]);
  });
});
