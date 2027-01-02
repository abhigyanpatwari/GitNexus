import {
  describe,
  expect,
  getRelationships,
  it,
  useFixture,
  type PipelineResult,
} from '../../../support/fixtures.js';

type Files = Record<string, string>;

/** The declarations of `name` that `caller` links to, as they are written. */
function selected(result: PipelineResult, files: Files, caller: string, name: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter(({ source, target }) => source === caller && target === name)
    .map(({ rel }) => {
      const { filePath, startLine } = result.graph.getNode(rel.targetId)!.properties;
      return files[filePath as string].split('\n')[startLine as number].trim();
    });
}

describe('C++ overloads chosen by an argument that is a call', () => {
  const files = {
    'api.h': `#pragma once
#include <utility>
struct Money { Money doubled() const; };
struct Row {
  Money price() const;
  int count() const;
};
Money parse(int);
int parse(const char*);
void print(Money);
void print(int);
namespace app {
struct Config {};
struct Profile : Config {};
Config load();
Profile profile();
void show(const Config&);
void show(int);
}`,
    'main.cpp': `#include "api.h"
struct S {};
S make();
S& pick(S&);
S&& steal(S&);
const S view();
S* find();
void bind(const S&);
void bind(S&&);
void value() { bind(make()); }
void lvalue(S& s) { bind(pick(s)); }
void expiring(S& s) { bind(steal(s)); }
void constant() { bind(view()); }
void moved(S& s) { bind(std::move(s)); }
void moved_constant(const S& s) { bind(std::move(s)); }
void store(S);
void store(S*);
void pointer() { store(find()); }
void object() { store(make()); }
void from_header() { print(parse(1)); }
void from_header_text() { print(parse("1")); }
void nested() { print(parse(parse("1"))); }
void from_object(Row& row) { print(row.price()); }
void through_pointer(const Row* row) { print(row->count()); }
void by_namespace() { show(app::load()); }
void temporary() { show(app::Config()); }
void base() { show(app::profile()); }
void qualified() { app::show(app::load()); }
struct Report {
  void add(const Money&);
  void add(int);
  Money total();
  void own() { add(total()); }
};
void to_object(Report& report, Row& row) { report.add(row.price()); }
void pair(int, Money);
void pair(Money, int);
void own_class(const Money& money) { print(money.doubled()); }
void second() { pair(parse("1"), parse(1)); }
void first() { pair(parse(1), 2); }`,
  };
  const result = useFixture('cpp-argument-calls', files);

  it.each([
    ['value', 'bind', 'void bind(S&&);'],
    ['lvalue', 'bind', 'void bind(const S&);'],
    ['expiring', 'bind', 'void bind(S&&);'],
    ['constant', 'bind', 'void bind(const S&);'],
    ['moved', 'bind', 'void bind(S&&);'],
    ['moved_constant', 'bind', 'void bind(const S&);'],
    ['pointer', 'store', 'void store(S*);'],
    ['object', 'store', 'void store(S);'],
    ['from_header', 'print', 'void print(Money);'],
    ['from_header_text', 'print', 'void print(int);'],
    ['nested', 'print', 'void print(Money);'],
    ['from_object', 'print', 'void print(Money);'],
    ['through_pointer', 'print', 'void print(int);'],
    ['by_namespace', 'show', 'void show(const Config&);'],
    ['temporary', 'show', 'void show(const Config&);'],
    ['base', 'show', 'void show(const Config&);'],
    ['qualified', 'show', 'void show(const Config&);'],
    ['own', 'add', 'void add(const Money&);'],
    ['to_object', 'add', 'void add(const Money&);'],
    ['own_class', 'print', 'void print(Money);'],
    ['second', 'pair', 'void pair(int, Money);'],
    ['first', 'pair', 'void pair(Money, int);'],
  ])('%s calls the overload of %s that takes the result', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });
});

describe('C++ arguments with comments between them', () => {
  // Each call is written without comments, then with them.
  const pairs: [label: string, call: string, commented: string, name: string, target: string][] = [
    ['result', 'print(make())', 'print(/* amount */ make())', 'print', 'void print(Money);'],
    ['nested', 'print(only(1))', 'print(only(1 /* one */) /* two */)', 'print', 'void print(int);'],
    [
      'order',
      'pair(only(1), make())',
      'pair(only(1) /* left */, /* right */ make())',
      'pair',
      'void pair(int, Money);',
    ],
    ['line', 'pair(make(), 1)', 'pair( // left\n  make(), 1)', 'pair', 'void pair(Money, int);'],
    ['variable', 'print(money)', 'print(/* amount */ money)', 'print', 'void print(Money);'],
    ['literal', 'print(1)', 'print(1 /* amount */)', 'print', 'void print(int);'],
    [
      'moved',
      'keep(std::move(money))',
      'keep(/* it */ std::move(money))',
      'keep',
      'void keep(Money&&);',
    ],
    ['lvalue', 'keep(money)', 'keep(money /* it */)', 'keep', 'void keep(Money&);'],
    ['member', 'row.add(make())', 'row.add(/* amount */ make())', 'add', 'void add(Money);'],
    [
      'qualified',
      'app::log(1, money)',
      'app::log(/* id */ 1, money)',
      'log',
      'void log(int, Money);',
    ],
    ['associated', 'show(config)', 'show(/* all */ config)', 'show', 'void show(Config);'],
    [
      'deduced',
      'store(count)',
      'store(/* it */ count)',
      'store',
      'template <class T> void store(T&&);',
    ],
  ];
  const callers = pairs.map(
    ([
      label,
      call,
      commented,
    ]) => `void ${label}(Money money, Row& row, app::Config config, int count) {
  ${call};
}
void ${label}_commented(Money money, Row& row, app::Config config, int count) {
  ${commented};
}`,
  );
  const files = {
    'main.cpp': `#include <utility>
struct Money {};
struct Row {
  void add(int);
  void add(Money);
};
Money make();
int only(int);
void print(int);
void print(Money);
void print(int, Money);
void pair(int, Money);
void pair(Money, int);
void keep(Money&);
void keep(Money&&);
template <class T> void store(T&&);
template <class T> void store(const T&);
namespace app {
struct Config {};
void show(Config);
void log(int);
void log(int, Money);
}
void show(int);
${callers.join('\n')}`,
  };
  const result = useFixture('cpp-argument-comments', files);

  it.each(pairs)('selects the same function for %s', (label, _call, _commented, name, target) => {
    expect(selected(result(), files, label, name)).toEqual([target]);
    expect(selected(result(), files, `${label}_commented`, name)).toEqual([target]);
  });
});

describe('C++ argument calls and classes that share a name', () => {
  const files = {
    'shapes.h': `#pragma once
namespace flat { struct Point {}; }
namespace solid { struct Point {}; }`,
    'factories.h': `#pragma once
#include <vector>
#include "shapes.h"
namespace flat {
Point origin();
std::vector<Point> cloud();
void mark(Point);
void scan(std::vector<Point>);
void join(Point, solid::Point);
}
namespace solid {
Point origin();
Point center();
void mark(flat::Point);
void scan(std::vector<flat::Point>);
}
namespace drawn {
struct Dot : flat::Point {};
Dot dot();
union Word {};
Word word();
struct Pen {
  enum class Tip { thin };
  Tip tip();
};
void use(Word);
void use(Pen::Tip, int = 0);
}
void use(int);`,
    'main.cpp': `#include "factories.h"
struct Point {};
Point origin();
void draw(Point);
void draw(flat::Point, int = 0);
void draw(solid::Point, int = 0, int = 0);
void global() { draw(origin()); }
void in_plane() { draw(flat::origin()); }
void in_space() { draw(solid::origin()); }
namespace solid {
void trace(Point);
void trace(int);
void reopened() { trace(center()); }
}
struct Holder {
  struct Point {};
  Point corner();
  void move(Point);
  void move(flat::Point, int = 0);
  void nested() { move(corner()); }
};
struct Plane {
  flat::Point origin();
  void hides() { draw(origin()); }
};
void own_namespace() { mark(flat::origin()); }
void namespace_of_argument() { scan(flat::cloud()); }
void namespace_of_base() { mark(drawn::dot()); }
void namespaces_of_each() { join(flat::origin(), solid::origin()); }
void namespace_of_union() { use(drawn::word()); }
void namespace_of_nested_enum(drawn::Pen& pen) { use(pen.tip()); }`,
  };
  const result = useFixture('cpp-argument-call-classes', files);

  it.each([
    ['global', 'draw', 'void draw(Point);'],
    ['in_plane', 'draw', 'void draw(flat::Point, int = 0);'],
    ['in_space', 'draw', 'void draw(solid::Point, int = 0, int = 0);'],
    ['reopened', 'trace', 'void trace(Point);'],
    ['nested', 'move', 'void move(Point);'],
    ['hides', 'draw', 'void draw(flat::Point, int = 0);'],
    ['own_namespace', 'mark', 'void mark(Point);'],
    ['namespace_of_argument', 'scan', 'void scan(std::vector<Point>);'],
    ['namespace_of_base', 'mark', 'void mark(Point);'],
    ['namespaces_of_each', 'join', 'void join(Point, solid::Point);'],
    ['namespace_of_union', 'use', 'void use(Word);'],
    ['namespace_of_nested_enum', 'use', 'void use(Pen::Tip, int = 0);'],
  ])('%s calls %s with the class its callee returns', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });
});

describe('C++ argument calls and the functions found through their class', () => {
  const files = {
    'main.cpp': `#include <utility>
namespace flat {
struct Point {
  friend void paint(Point) {}
  friend void label(Point);
  void erase(Point);
};
void label(Point);
struct Dot : Point {};
struct Brush {
  friend void stroke(Point) {}
};
struct Kit {
  struct Part {};
  friend void pack(Part) {}
  Part part();
};
Point origin();
Dot dot();
void show(Point);
using Spot = Point;
void join(Point, Spot);
void inside() { label(origin()); }
}
namespace solid {
struct Point {};
void show(Point);
}
struct Any {
  Any(flat::Point);
  Any(solid::Point);
};
void stroke(Any);
void erase(Any);
void show(Any);
void join(int, int);
void own_friend() { paint(flat::origin()); }
void friend_of_base() { paint(flat::dot()); }
void friend_of_outer_class(flat::Kit& kit) { pack(kit.part()); }
void friend_of_another_class() { stroke(flat::origin()); }
void member_of_the_class() { erase(flat::origin()); }
void moved_flat(flat::Point x) { show(std::move(x)); }
void moved_solid(const solid::Point& x) { show(std::move(x)); }
void moved_beside_alias(flat::Point x) { join(std::move(x), flat::origin()); }
union Word {};
const Word word();
void write(const Word&);
void write(Word&&);
void constant_union() { write(word()); }`,
  };
  const result = useFixture('cpp-argument-call-friends', files);

  it.each([
    ['own_friend', 'paint', 'friend void paint(Point) {}'],
    ['friend_of_base', 'paint', 'friend void paint(Point) {}'],
    ['friend_of_outer_class', 'pack', 'friend void pack(Part) {}'],
    ['inside', 'label', 'void label(Point);'],
    ['friend_of_another_class', 'stroke', 'void stroke(Any);'],
    ['member_of_the_class', 'erase', 'void erase(Any);'],
    ['moved_beside_alias', 'join', 'void join(Point, Spot);'],
    ['constant_union', 'write', 'void write(const Word&);'],
  ])('%s calls the %s that C++ finds', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });

  it.each([
    ['moved_flat', 'flat'],
    ['moved_solid', 'solid'],
  ])('%s looks in the namespace of the class of the variable', (caller, namespace) => {
    const calls = getRelationships(result(), 'CALLS').filter(({ source }) => source === caller);
    const targets = calls.map(({ rel }) => result().graph.getNode(rel.targetId)!.properties);
    const first = files['main.cpp'].split('\n').indexOf(`namespace ${namespace} {`);
    expect(targets).toHaveLength(1);
    expect(targets[0].name).toBe('show');
    expect(files['main.cpp'].split('\n').indexOf('void show(Point);', first)).toBe(
      targets[0].startLine,
    );
  });
});

describe('C++ argument calls whose type is not known', () => {
  const files = {
    'main.cpp': `#include <cstdint>
#include <stdexcept>
#include <utility>
#include "missing.h"
struct S {};
struct T {};
using Alias = S;
enum Level { low };
S make();
Level level();
std::int64_t wide();
long count();
std::runtime_error failure();
Alias named();
S either(int);
T either(double);
S* find();
void take(S);
void take(T);
void aliased(Alias);
void aliased(...);
void number(std::int64_t);
void number(double);
void report(const std::exception&);
void report(...);
void flag(int);
void flag(...);
template <class T> T zero(int);
namespace lib {
void store(S);
void store(T);
}
void alias_parameter() { aliased(make()); }
void alias_result() { take(named()); }
void tied(S s) { take(either(s)); }
void standard_alias() { number(wide()); }
void standard_parameter() { number(count()); }
void standard_base() { report(failure()); }
void enumeration() { flag(level()); }
void template_parameter() { take(zero<S>(1)); }
void not_declared() { take(unknown()); }
void unknown_object(Missing& m) { take(m.make()); }
struct Feed : Missing {
  using Missing::next;
  S next(int);
  T last(int);
};
void unknown_overloads(Feed& feed) { take(feed.next('a')); }
void own_overloads(Feed& feed) { take(feed.last('a')); }
struct Owner {
  T make();
  void hidden() { auto make = [] { return S(); }; take(make()); }
};
void address() { lib::store(find()); }
void moved_address(S* s) { lib::store(std::move(s)); }
namespace app {
struct Bar {};
struct Config {};
Config load();
int operator<<(int, const Bar&);
}
int check(app::Config);
void shifted() { check(app::load()) << 1; }`,
  };
  const result = useFixture('cpp-argument-call-unknowns', files);

  it.each([
    ['alias_parameter', 'aliased'],
    ['alias_result', 'take'],
    ['tied', 'take'],
    ['standard_alias', 'number'],
    ['standard_parameter', 'number'],
    ['standard_base', 'report'],
    ['enumeration', 'flag'],
    ['template_parameter', 'take'],
    ['not_declared', 'take'],
    ['unknown_object', 'take'],
    ['unknown_overloads', 'take'],
    ['hidden', 'take'],
    ['address', 'store'],
    ['moved_address', 'store'],
    ['shifted', 'operator<<'],
  ])('%s does not guess an overload of %s', (caller, name) => {
    expect(selected(result(), files, caller, name)).toEqual([]);
  });

  it('knows the overloads that a class does not take from an unknown base', () => {
    expect(selected(result(), files, 'own_overloads', 'take')).toEqual(['void take(T);']);
  });
});

describe('C++ argument calls and types that only look alike', () => {
  const files = {
    'shapes.h': `#pragma once
struct Money {};
struct Item { Money cost(); };
struct Crate {};
template <class T> struct Box : Crate { Box self(); };
namespace lib {
struct Item {};
Box<Item> pack();
using Alias = Item;
Box<Alias> renamed();
}`,
    'main.cpp': `#include "shapes.h"
struct Holder { struct Item { int cost(); }; };
void print(Money);
void print(int);
void nested_name(Item& item) { print(item.cost()); }
void open(Box<Item>);
void open(Box<lib::Item>, int = 0);
void open(...);
void same_text() { open(lib::pack()); }
using Alias = Item;
Box<Item> packed();
void wrap(Box<Alias>);
void wrap(const Crate&);
void alias_argument() { wrap(packed()); }
Box<Alias> renamed();
void unwrap(Box<Item>);
void unwrap(const Crate&);
void alias_in_result() { unwrap(renamed()); }
void stack(Box<Alias>);
void stack(const Crate&);
void same_alias() { stack(lib::renamed()); }
void only(Box<Item>);
void only(...);
void injected_name(Box<Money>& box) { only(box.self()); }`,
  };
  const result = useFixture('cpp-argument-call-lookalikes', files);

  it.each([
    ['nested_name', 'print'],
    ['same_text', 'open'],
    ['alias_argument', 'wrap'],
    ['alias_in_result', 'unwrap'],
    ['same_alias', 'stack'],
    ['injected_name', 'only'],
  ])('%s does not guess an overload of %s', (caller, name) => {
    expect(selected(result(), files, caller, name)).toEqual([]);
  });
});

describe('C++ argument calls to a single function', () => {
  const files = {
    'main.cpp': `#include <utility>
struct S {};
struct Conv { Conv(const S&); };
S make();
void accept(const Conv&);
void convert() { accept(make()); }
void arity(S);
void arity(S, int);
void by_count() { arity(make(), 1); }
namespace app {
struct Config {};
void load(const Config&);
}
void by_namespace() { load(app::Config()); }
struct Cache {
  template <class K, class... Args> void emplace(K&&, Args&&...) {}
  void store(S&& s) { emplace(std::move(s), 1); }
};`,
  };
  const result = useFixture('cpp-argument-call-single', files);

  it.each([
    ['convert', 'accept', 'void accept(const Conv&);'],
    ['by_count', 'arity', 'void arity(S, int);'],
    ['by_namespace', 'load', 'void load(const Config&);'],
    ['store', 'emplace', 'template <class K, class... Args> void emplace(K&&, Args&&...) {}'],
  ])('%s calls the only candidate %s', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });
});

describe('C++ argument calls and names with another meaning where they are written', () => {
  const files = {
    'main.cpp': `#include <cstddef>
#include <functional>
#include <string>
#include <utility>
struct Base {};
struct S : Base {};
struct Value {};
struct Money {};
S make();
void take(S);
void take(Value);
void print(Money);
void print(int);
namespace renamed {
using Value = S;
Value get();
}
void hidden_class() { take(renamed::get()); }
struct Wide { Money at(int); };
struct Both : Wide {
  using Wide::at;
  int at(long);
};
void introduced(Both& both) { print(both.at(1)); }
struct Row { Money price(); };
struct Handle {
  Row* operator->();
  int price();
};
void arrow(Handle& handle) { print(handle->price()); }
void dot(Handle& handle) { print(handle.price()); }
int amount();
template <class T> struct Part { Money amount(); };
template <class T> struct Whole : Part<T> {
  void dependent() { print(amount()); }
};
using Alias = S;
void sink(const Base&);
void sink(Alias&&);
void moved(S s) { sink(std::move(s)); }
const char* label();
namespace names {
void put(char);
void put(const std::string&);
void edit(S&);
void edit(const Base&);
}
void characters() { names::put(label()); }
void category() { names::edit(make()); }
enum Level { low };
const Level level();
void set(const Level&);
void set(Level&&);
void scalar() { set(level()); }
const std::string title();
void write(const std::string&);
void write(std::string&&);
void standard() { write(title()); }
const std::byte first();
void push(const std::byte&);
void push(std::byte&&);
void standard_enum() { push(first()); }
const int* cells();
void fill(int*);
void fill(const int*);
void constant_cells() { fill(cells()); }
namespace text {
struct string {};
string make();
void parse(string);
}
void named_as_standard() { parse(text::make()); }
namespace app {
struct Config {};
Config load();
using Handler = std::function<void()>;
void on(Handler);
}
void on(const app::Config&);
void other_meaning() { on(app::load()); }
void moved_other(app::Config config) { on(std::move(config)); }`,
  };
  const result = useFixture('cpp-argument-call-meanings', files);

  it.each([
    ['hidden_class', 'take'],
    ['introduced', 'print'],
    ['arrow', 'print'],
    ['dependent', 'print'],
    ['moved', 'sink'],
    ['characters', 'put'],
    ['category', 'edit'],
  ])('%s does not guess an overload of %s', (caller, name) => {
    expect(selected(result(), files, caller, name)).toEqual([]);
  });

  it.each([
    ['dot', 'print', 'void print(int);'],
    ['scalar', 'set', 'void set(Level&&);'],
    ['standard', 'write', 'void write(const std::string&);'],
    ['standard_enum', 'push', 'void push(std::byte&&);'],
    ['constant_cells', 'fill', 'void fill(const int*);'],
    ['named_as_standard', 'parse', 'void parse(string);'],
    ['other_meaning', 'on', 'void on(const app::Config&);'],
    ['moved_other', 'on', 'void on(const app::Config&);'],
  ])('%s calls the overload of %s that takes the result', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });
});

describe('C++ argument calls and the scope that supplies the callee', () => {
  const files = {
    'main.cpp': `#include <functional>
#include <vector>
struct S {};
struct T {};
void take(S);
void take(T);
S make();
namespace app {
struct Config {};
Config load();
T convert(Config);
T choose(Config);
}
std::function<S(app::Config)> convert;
void variable(app::Config config) { take(convert(config)); }
void block(app::Config config) {
  S choose(app::Config);
  take(choose(config));
}
T origin();
struct Plane { S origin(); };
struct Slope : Plane {
  void inherited() { take(origin()); }
};
struct Store {
  void keep(const S&);
  void keep(S&&);
};
void member(Store& store) { store.keep(make()); }
struct Outer {
  struct Item {};
  static Item first();
};
struct Item {};
Outer::Item nested();
void pass(Item);
void pass(Outer::Item, int = 0);
void nested_class() { pass(nested()); }
template <class X> struct List {
  struct Item {};
};
List<int>::Item head();
void walk(const List<int>&);
void walk(...);
void nested_in_template() { walk(head()); }
template <class X> void visit(X*);
void visit(S);
void beside_template() { visit(make()); }
namespace lib {
template <class X> struct Box { Box<int> first(); };
Box<int> pack();
void open(const Box<int>&);
}
void open(T);
void associated() { open(lib::pack()); }
void associated_member(lib::Box<S>& box) { open(box.first()); }
void call(void (*)());
void call(S);
void beside_callback() { call(make()); }
std::vector<S> many();
void each(std::vector<S>);
void each(std::vector<T>);
void by_arguments() { each(many()); }
struct Coin {
  Coin(long);
  Coin twice();
};
void toss(Coin);
void toss(T);
void own_name(Coin& coin) { toss(coin.twice()); }
S (*maker())();
void start(S);
void start(S (*)(), int = 0);
void returned_callback() { start(maker()); }
template <class X> struct Part { Part self(); };
void only(Part<T>);
void only(...);
void own_arguments(Part<S>& part) { only(part.self()); }`,
  };
  const result = useFixture('cpp-argument-call-scopes', files);

  it.each([
    ['block', 'take', 'void take(S);'],
    ['inherited', 'take', 'void take(S);'],
    ['member', 'keep', 'void keep(S&&);'],
    ['nested_class', 'pass', 'void pass(Outer::Item, int = 0);'],
    ['beside_template', 'visit', 'void visit(S);'],
    ['associated', 'open', 'void open(const Box<int>&);'],
    ['associated_member', 'open', 'void open(const Box<int>&);'],
    ['beside_callback', 'call', 'void call(S);'],
    ['by_arguments', 'each', 'void each(std::vector<S>);'],
    ['own_name', 'toss', 'void toss(Coin);'],
  ])('%s calls the overload of %s that takes the result', (caller, name, declaration) => {
    expect(selected(result(), files, caller, name)).toEqual([declaration]);
  });

  it.each([
    ['variable', 'take'],
    ['nested_in_template', 'walk'],
    ['own_arguments', 'only'],
    ['returned_callback', 'start'],
  ])('%s does not guess an overload of %s', (caller, name) => {
    expect(selected(result(), files, caller, name)).toEqual([]);
  });
});
