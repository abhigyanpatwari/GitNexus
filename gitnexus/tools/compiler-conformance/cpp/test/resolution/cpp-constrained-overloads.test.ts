import {
  describe,
  expect,
  getNodesByLabelFull,
  getRelationships,
  it,
  type PipelineResult,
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

/** The overload each caller selects, by the start of its declaration. */
function selected(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .map(({ source, rel }) => {
      const node = result.graph.getNode(rel.targetId);
      return [source, node?.properties.startLine];
    })
    .sort();
}

describe('C++ constraints that depend on other names', () => {
  const result = useFixture('cpp-constraint-names', {
    'main.cpp': `#include <type_traits>
template<class A, class B> struct Pair {};
using I = int;
struct Flags { static constexpr int T = 1; };
namespace api {
template<class T> requires std::is_integral_v<T> void aliased(Pair<T, I>);
template<class T> void aliased(Pair<T, int>, int = 0);
template<class T> requires (Flags::T == 1) void member(T);
template<class V> requires (Flags::T == 1) void member(V) {}
}
void deduced(Pair<double, int> p) { api::aliased(p); }
void qualified() { api::member(1); }`,
  });

  it('rejects a constraint behind an alias and leaves Flags::T alone', () => {
    expect(selected(result())).toEqual([
      ['deduced', 6],
      ['qualified', 8],
    ]);
  });
});

describe('C++ enable_if in a return type', () => {
  const source = `#include <type_traits>
#include <cstdint>
struct S {};
using Int = int;
typedef unsigned char Byte;
using Same = S;
using Pointer = int*;
struct One { using Local = int; };
struct Two { using Local = S; };
namespace api {
template<class T> std::enable_if_t<std::is_integral_v<T>, int> pick(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>, int> pick(T) { return 2; }
template<class T> typename std::enable_if<std::is_integral<T>::value && !std::is_same<T, bool>::value, int>::type both(T);
template<class T> typename std::enable_if<std::is_floating_point<T>::value, int>::type both(T) { return 2; }
template<class T> auto tail(T) -> std::enable_if_t<std::is_pointer<T>::value>;
template<class T> auto tail(T) -> std::enable_if_t<(std::is_class<T>::value)> {}
template<class T> std::enable_if_t<std::is_class_v<T>, int> object(const T&);
template<class T> std::enable_if_t<!std::is_class_v<T>, int> object(const T&) { return 2; }
}
template<class T> std::enable_if_t<std::is_integral_v<T>, int> plain(T);
template<class T> std::enable_if_t<!std::is_integral_v<T>, int> plain(T) { return 2; }
struct Member {
  template<class T> std::enable_if_t<std::is_integral_v<T>, int> pick(T) { return 1; }
  template<class T> std::enable_if_t<std::is_floating_point_v<T>, int> pick(T) { return 2; }
};
void integer() { api::pick(1); }
void floating() { api::pick(1.5); }
void fixedWidth(std::uint32_t x) { api::pick(x); }
void alias(Int x) { api::pick(x); }
void typedefName(Byte x) { api::pick(x); }
void classAlias(Same x) { api::pick(x); }
void pointerAlias(Pointer x) { api::pick(x); }
void conflicting(One::Local x) { api::pick(x); }
void conjunction() { api::both(1); }
void conjunctionElse() { api::both(1.5); }
void trailing(int* x) { api::tail(x); }
void trailingElse(S x) { api::tail(x); }
void reference(const S& x) { api::object(x); }
void referenceElse(Int x) { api::object(x); }
void explicitInteger() { api::pick<int>(1.5); }
void explicitFloating() { api::pick<double>(1); }
void explicitAlias() { plain<Int>(1.5); }
void unqualified() { plain(1.5); }
void member(Member m) { m.pick(1.5); }
void memberExplicit(Member m) { m.pick<int>(1.5); }`;
  const result = useFixture('cpp-return-type-conditions', { 'main.cpp': source });
  const line = (text: string) => source.split('\n').findIndex((row) => row.includes(text));

  it('selects the overload whose condition holds for the argument', () => {
    const [integral, other] = [line('int> pick(T);'), line('int> pick(T) { return 2; }')];
    const plain = line('int> plain(T);');
    expect(selected(result()).filter(([caller]) => !`${caller}`.startsWith('member'))).toEqual([
      ['alias', integral],
      ['classAlias', other],
      ['conflicting', integral],
      ['conjunction', line('is_integral<T>::value &&')],
      ['conjunctionElse', line('std::is_floating_point<T>::value')],
      ['explicitAlias', plain],
      ['explicitFloating', other],
      ['explicitInteger', integral],
      ['fixedWidth', integral],
      ['floating', other],
      ['integer', integral],
      ['pointerAlias', other],
      ['reference', line('std::is_class_v<T>, int> object')],
      ['referenceElse', line('!std::is_class_v<T>, int> object')],
      ['trailing', line('is_pointer<T>')],
      ['trailingElse', line('is_class<T>::value')],
      ['typedefName', integral],
      ['unqualified', plain + 1],
    ]);
  });

  it('links a member template, whose overloads still share one node', () => {
    const members = selected(result()).filter(([caller]) => `${caller}`.startsWith('member'));
    expect(members.map(([caller]) => caller)).toEqual(['member', 'memberExplicit']);
  });
});

describe('C++ constraints on explicit template arguments', () => {
  const source = `#include <type_traits>
using Int = int;
using Reference = int&;
struct Item {};
template<class T> requires std::is_integral_v<T> void only(int);
template<class T> requires std::is_floating_point_v<T> void only(int);
template<class, class T> requires std::is_integral_v<T> void second(int);
template<class, class T> requires std::is_floating_point_v<T> void second(int);
template<class T> requires std::is_reference_v<T> void kind(T);
template<class T> requires std::is_pointer_v<T> void kind(T);
namespace api {
template<class T> requires std::is_integral_v<T> void none();
template<class T> requires (!std::is_integral_v<T>) void none();
template<class T> requires std::is_reference_v<T> void kind(T);
template<class T> requires std::is_pointer_v<T> void kind(T);
}
struct Member {
  template<class T> requires std::is_integral_v<T> void only(int);
  template<class T> requires std::is_floating_point_v<T> void only(int);
};
void floating() { only<double>(1); }
void alias() { only<Int>(1); }
void unnamed() { second<int, double>(1); }
void reference(int* p) { kind<int*&>(p); }
void pointer(int* p) { kind<int*>(p); }
void referenceAlias(int x) { kind<Reference>(x); }
void noArguments() { api::none<int>(); }
void noArgumentsClass() { api::none<Item>(); }
void qualifiedReference(int* p) { api::kind<int*&>(p); }
void qualifiedPointer(int* p) { api::kind<int*>(p); }
void member(Member m) { m.only<double>(1); }`;
  const result = useFixture('cpp-explicit-constraint-arguments', { 'main.cpp': source });
  const lines = (text: string) =>
    source.split('\n').flatMap((row, i) => (row.includes(text) ? [i] : []));

  it('checks the written type, also if only the constraint mentions it', () => {
    const [free, method] = lines('is_floating_point_v<T> void only');
    const [reference, qualifiedReference] = lines('is_reference_v<T> void kind');
    const [pointer, qualifiedPointer] = lines('is_pointer_v<T> void kind');
    expect(selected(result())).toEqual([
      ['alias', lines('is_integral_v<T> void only')[0]],
      ['floating', free],
      ['member', method],
      ['noArguments', lines('requires std::is_integral_v<T> void none')[0]],
      ['noArgumentsClass', lines('!std::is_integral_v<T>')[0]],
      ['pointer', pointer],
      ['qualifiedPointer', qualifiedPointer],
      ['qualifiedReference', qualifiedReference],
      ['reference', reference],
      ['referenceAlias', reference],
      ['unnamed', lines('is_floating_point_v<T> void second')[0]],
    ]);
  });
});

describe('C++ traits named without std', () => {
  const own = useFixture('cpp-own-trait', {
    'main.cpp': `#include <type_traits>
namespace own {
template<class T> struct is_integral { static constexpr bool value = true; };
template<class T> std::enable_if_t<is_integral<T>::value, int> pick(T);
void ownTrait() { pick(1.5); }
}`,
  });
  const result = useFixture('cpp-unqualified-traits', {
    'common.h': `#include <type_traits>
using namespace std;`,
    'shared.cpp': `#include "common.h"
namespace shared {
template<class T> enable_if_t<is_integral<T>::value, int> pick(T);
template<class T> enable_if_t<!is_integral<T>::value, int> pick(T);
void fromHeader() { pick(1.5); }
}`,
    'main.cpp': `#include <type_traits>
namespace directive {
using namespace std;
template<class T> enable_if_t<is_integral<T>::value, int> pick(T);
template<class T> enable_if_t<!is_integral<T>::value, int> pick(T);
void wholeNamespace() { pick(1.5); }
}
namespace declaration {
using std::is_integral_v;
template<class T> std::enable_if_t<is_integral_v<T>, int> pick(T);
template<class T> std::enable_if_t<!is_integral_v<T>, int> pick(T);
void oneName() { pick(1); }
}`,
  });

  const negated = (run: Parameters<typeof getRelationships>[0]) =>
    getRelationships(run, 'CALLS')
      .map(({ source, rel }) => [source, rel.targetId.includes('!')])
      .sort();

  it('evaluates a trait that a using-directive or declaration brings in', () => {
    expect(negated(result())).toEqual([
      ['fromHeader', true],
      ['oneName', false],
      ['wholeNamespace', true],
    ]);
  });

  it('keeps a call whose trait the project declares itself', () => {
    expect(negated(own())).toEqual([['ownTrait', false]]);
  });
});
