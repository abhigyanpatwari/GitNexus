import {
  describe,
  expect,
  getRelationships,
  it,
  type PipelineResult,
  useFixture,
} from '../../../support/fixtures.js';

function memberCalls(result: PipelineResult) {
  return getRelationships(result, 'CALLS')
    .filter(({ rel }) => rel.targetId.startsWith('Method:'))
    .map(({ source, rel }) => [source, rel.targetId])
    .sort();
}

describe('C++ ordinary factory return declarators', () => {
  const result = useFixture('cpp-ordinary-factory-declarators', {
    'main.cpp': `struct Item { void read(); void read() const; };
namespace api {
Item plain(), *later(), &last();
Item const* after();
const Item* before();
auto trailing() -> Item const*;
Item* const& slot();
}
namespace handle = api;
void plainValue() { handle::plain().read(); }
void pointer() { handle::later()->read(); }
void reference() { handle::last().read(); }
void postfix() { handle::after()->read(); }
void prefix() { api::before()->read(); }
void trailing() { auto p = api::trailing(); p->read(); }
void pointerCv() { api::slot()->read(); }
void wrongDot() { handle::later().read(); }
void wrongArrow() { handle::plain()->read(); }`,
  });

  it('uses the selected declarator and distinguishes pointer cv from pointee cv', () => {
    const read = 'Method:main.cpp:Item.read#0';
    expect(memberCalls(result())).toEqual([
      ['plainValue', read],
      ['pointer', read],
      ['pointerCv', read],
      ['postfix', read + '$const'],
      ['prefix', read + '$const'],
      ['reference', read],
      ['trailing', read + '$const'],
    ]);
  });
});

describe('C++ qualified factory receiver categories', () => {
  const result = useFixture('cpp-factory-receiver-categories', {
    'main.cpp': `struct Item {
  void pick() &; void pick() &&;
  void left() &; void right() &&;
};
namespace api {
Item plain();
Item& borrow();
template<class T> T make();
template<class T> T& ref();
template<class T> T&& move();
template<class T> T*& slot();
}
void plain() { api::plain().pick(); }
void borrow() { api::borrow().pick(); }
void temporary() { api::make<Item>().pick(); }
void named() { auto item = api::make<Item>(); item.pick(); }
void reference() { api::ref<Item>().pick(); }
void moved() { api::move<Item>().pick(); }
void collapsed() { api::move<Item&>().pick(); }
void directPointer() { api::slot<Item>()->pick(); }
void storedPointer() { auto p = api::slot<Item>(); p->pick(); }
void badLeft() { api::make<Item>().left(); }
void badRight() { api::ref<Item>().right(); }
void badDot() { api::slot<Item>().left(); }`,
  });

  it('chooses the exact ref-qualified overload and rejects unbindable receivers', () => {
    const lvalue = 'Method:main.cpp:Item.pick#0~receiver:none-lvalue';
    const rvalue = 'Method:main.cpp:Item.pick#0~receiver:none-rvalue';
    expect(memberCalls(result())).toEqual([
      ['borrow', lvalue],
      ['collapsed', lvalue],
      ['directPointer', lvalue],
      ['moved', rvalue],
      ['named', lvalue],
      ['plain', rvalue],
      ['reference', lvalue],
      ['storedPointer', lvalue],
      ['temporary', rvalue],
    ]);
  });
});

describe('C++ factory deduction across a local alias', () => {
  const result = useFixture('cpp-factory-argument-origin', {
    'main.cpp': `struct First { void run(); };
struct Second { void run(); };
using Alias = First;
namespace api { template<class T> T make(T); template<class T> T create(); }
void direct(Alias x) { using Alias = Second; api::make(x).run(); }
void stored(Alias x) { using Alias = Second; auto y = api::make(x); y.run(); }
void explicitType() { using Alias = Second; api::create<Alias>().run(); }`,
  });

  it('resolves deduction at the argument declaration and explicit types at the call', () => {
    const first = 'Method:main.cpp:First.run#0';
    expect(memberCalls(result())).toEqual([
      ['direct', first],
      ['explicitType', 'Method:main.cpp:Second.run#0'],
      ['stored', first],
    ]);
  });
});

describe('C++ standard wrapper construction', () => {
  const result = useFixture('cpp-standard-wrapper-constructors', {
    'main.cpp': `#include <memory>
#include <optional>
struct Dog { void bark(); };
void unique() { auto p = std::unique_ptr<Dog>(new Dog); p->bark(); }
void shared() { auto p = ::std::shared_ptr<Dog>(new Dog); p->bark(); }
void optional() { auto p = std::optional<Dog>(Dog{}); p->bark(); }
namespace client {
namespace std { template<class T> struct optional { optional(T); }; }
void shadow() { auto p = std::optional<Dog>(Dog{}); p->bark(); }
}`,
  });

  it('unwraps the three library constructors while honoring namespace shadowing', () => {
    const bark = 'Method:main.cpp:Dog.bark#0';
    expect(memberCalls(result())).toEqual([
      ['optional', bark],
      ['shared', bark],
      ['unique', bark],
    ]);
  });
});

describe('C++ constness of a standard factory result', () => {
  const result = useFixture('cpp-standard-factory-constness', {
    'main.cpp': `#include <memory>
#include <optional>
struct Item { void read(); void read() const; void only(); };
void constOptional() { const auto p = std::make_optional<Item>(); p->read(); }
void postfixConst() { auto const p = std::make_optional<Item>(); p->read(); }
void constructed() { const auto p = std::optional<Item>(Item{}); p->read(); }
void copied() { auto q = std::make_optional<Item>(); const auto p = q; p->read(); }
void constElement() { auto p = std::make_optional<const Item>(Item{}); p->read(); }
void plainOptional() { auto p = std::make_optional<Item>(); p->read(); p->only(); }
void plainCopy() { const auto q = std::make_optional<Item>(); auto p = q; p->read(); }
void constUnique() { const auto p = std::make_unique<Item>(); p->read(); p->only(); }
void constShared() { const auto p = std::make_shared<Item>(); p->read(); p->only(); }
void constPointer() { const auto p = std::unique_ptr<Item>(new Item); p->read(); }
void nested() { const auto p = std::make_unique<std::optional<Item>>(); p->reset(); }
void badOptional() { const auto p = std::make_optional<Item>(); p->only(); }
void badConstructed() { const auto p = std::optional<Item>(Item{}); p->only(); }`,
  });

  it('applies the constness of an optional to its element but not of a smart pointer', () => {
    const only = 'Method:main.cpp:Item.only#0';
    const read = 'Method:main.cpp:Item.read#0';
    expect(memberCalls(result())).toEqual([
      ['constElement', read + '$const'],
      ['constOptional', read + '$const'],
      ['constPointer', read],
      ['constShared', only],
      ['constShared', read],
      ['constUnique', only],
      ['constUnique', read],
      ['constructed', read + '$const'],
      ['copied', read + '$const'],
      ['plainCopy', read],
      ['plainOptional', only],
      ['plainOptional', read],
      ['postfixConst', read + '$const'],
    ]);
  });
});

describe('C++ factory returning an alias of an incomplete template', () => {
  const result = useFixture('cpp-factory-incomplete-alias', {
    'main.cpp': `template<class T> struct Base;
using Alias = Base<int>;
namespace api { Alias* make(); }
void early() { api::make()->read(); }
template<class T> struct Base { void read(); };
void late() { api::make()->read(); }`,
  });

  it('requires a complete object at the member access', () => {
    expect(memberCalls(result())).toEqual([['late', 'Method:main.cpp:Base.read#0~c:16619u1']]);
  });
});

describe('C++ member calls on a qualified factory result', () => {
  const result = useFixture('cpp-factory-chained-members', {
    'main.cpp': `struct Leaf { void run(); };
struct Root { Leaf* ptr(); Leaf value(); Leaf* defined() { return nullptr; } };
namespace api { Root make(); Root* get(); }
namespace h = api;
void direct() { api::make().ptr()->run(); }
void via() { h::make().ptr()->run(); }
void inlineBody() { api::make()
  .defined()->run(); }
void pointer() { api::get()->value().run(); }
void through() { h::get()->ptr()->run(); }
void stored() { auto r = api::make(); r.ptr()->run(); }
void wrongDot() { api::make().ptr().run(); }
void wrongArrow() { api::get()->value()->run(); }
void badFirst() { api::make()->ptr()->run(); }`,
  });

  it('checks each dot and arrow on the immediate result, including aliased factories', () => {
    const run = 'Method:main.cpp:Leaf.run#0';
    const ptr = 'Method:main.cpp:Root.ptr#0';
    const value = 'Method:main.cpp:Root.value#0';
    expect(memberCalls(result())).toEqual([
      ['direct', run],
      ['direct', ptr],
      ['inlineBody', run],
      ['inlineBody', 'Method:main.cpp:Root.defined#0'],
      ['pointer', run],
      ['pointer', value],
      ['stored', run],
      ['stored', ptr],
      ['through', run],
      ['through', ptr],
      ['via', run],
      ['via', ptr],
      ['wrongArrow', value],
      ['wrongDot', ptr],
    ]);
  });
});

describe('C++ results of a static member factory', () => {
  const result = useFixture('cpp-static-member-factory', {
    'factory.h': `struct Widget { void run(); };
struct Gadget { void run(); };
struct Base { template<class T> static T* inherited(); };
struct Factory : Base {
  template<class T> static T* create();
  template<class T> static Gadget* create(int);
  template<class T, class U = T> static U* fallback();
  template<class T> static T value() { return T(); }
  template<class T> static auto deduced() { return new T(); }
  template<class T> static decltype(auto) exact() { return T(); }
  template<class T> static auto trailing() -> Gadget* { return nullptr; }
  static Gadget* plain();
  static Widget* plain(int);
};
namespace api {
struct Registry { struct Inner { template<class T> static T* get(); }; };
template<class T> struct Box {
  template<class U> static U* make();
  void run();
};
}
template<class T> T* Factory::create() { return new T(); }`,
    'main.cpp': `#include "factory.h"
using Alias = Factory;
void create() { auto p = Factory::create<Widget>(); p->run(); }
void chained() { Factory::create<Widget>()->run(); }
void alias() { auto p = Alias::create<Widget>(); p->run(); }
void overload() { auto p = Factory::create<Widget>(1); p->run(); }
void fallback() { auto p = Factory::fallback<Widget>(); p->run(); }
void inherited() { auto p = Factory::inherited<Widget>(); p->run(); }
void value() { auto p = Factory::value<Widget>(); p.run(); }
void deduced() { auto p = Factory::deduced<Widget>(); p->run(); }
void exact() { auto p = Factory::exact<Widget>(); p.run(); }
void trailing() { auto p = Factory::trailing<Widget>(); p->run(); }
void plain() { auto p = Factory::plain(); p->run(); }
void plainInt() { auto p = Factory::plain(1); p->run(); }
void nested() { auto p = api::Registry::Inner::get<Widget>(); p->run(); }
void applied() { auto p = api::Box<int>::make<Widget>(); p->run(); }`,
  });

  it('uses the return type of the selected member with its explicit arguments', () => {
    const widget = 'Method:factory.h:Widget.run#0';
    const gadget = 'Method:factory.h:Gadget.run#0';
    const runs = memberCalls(result()).filter(([, target]) => target.endsWith('.run#0'));
    expect(runs).toEqual([
      ['alias', widget],
      ['applied', widget],
      ['chained', widget],
      ['create', widget],
      ['deduced', widget],
      ['exact', widget],
      ['fallback', widget],
      ['inherited', widget],
      ['nested', widget],
      ['overload', gadget],
      ['plain', gadget],
      ['plainInt', widget],
      ['trailing', gadget],
      ['value', widget],
    ]);
  });
});

describe('C++ factories with a deduced return type', () => {
  const result = useFixture('cpp-deduced-factory-result', {
    'main.cpp': `#include <memory>
struct Widget { void run(); void run() const; };
struct Gadget { void run(); };
template<class T> struct Holder { void run(); };
namespace api {
template<class T> Holder<T> build();
template<class T> auto fixed() { return Gadget{}; }
template<class T> auto value() { return T{}; }
template<class T> auto converted() { return T(); }
template<class T> auto pointer() { return new T(); }
template<class T> auto made() { return std::make_unique<T>(); }
template<class T> auto variable() { auto p = std::make_unique<T>(); return p; }
template<class T> auto typed() { const T* p = new T(); return p; }
template<class T> auto holder() { return Holder<T>{}; }
template<class T> auto helper() { return build<T>(); }
template<class T> auto lambda() { auto make = [] { Gadget x; return x; }; T x; return x; }
template<class T> auto block() { { Gadget x; } T x; return x; }
template<class T> decltype(auto) shared() { static T one; return one; }
template<int N, class T> auto second() { return new T; }
template<class T> auto number() { return 1; }
}
void fixed() { auto p = api::fixed<Widget>(); p.run(); }
void value() { auto p = api::value<Widget>(); p.run(); }
void converted() { api::converted<Widget>().run(); }
void pointer() { api::pointer<Widget>()->run(); }
void made() { auto p = api::made<Widget>(); p->run(); }
void variable() { auto p = api::variable<Widget>(); p->run(); }
void typed() { auto p = api::typed<Widget>(); p->run(); }
void holder() { auto p = api::holder<Widget>(); p.run(); }
void helper() { auto p = api::helper<Widget>(); p.run(); }
void lambda() { auto p = api::lambda<Widget>(); p.run(); }
void block() { auto p = api::block<Widget>(); p.run(); }
void shared() { api::shared<Widget>().run(); }
void second() { api::second<1, Widget>()->run(); }
void number() { api::number<Widget>(); }`,
  });

  it('types the call from what the body returns', () => {
    const widget = 'Method:main.cpp:Widget.run#0';
    const runs = memberCalls(result())
      // helper returns Holder<Widget>, but the result of build is not followed yet.
      .filter(([caller, target]) => caller !== 'helper' && target.includes('.run#0'))
      .map(([caller, target]) => [caller, target.split('~c:', 1)[0]]);
    expect(runs).toEqual([
      ['block', widget],
      ['converted', widget],
      ['fixed', 'Method:main.cpp:Gadget.run#0'],
      ['holder', 'Method:main.cpp:Holder.run#0'],
      ['lambda', widget],
      ['made', widget],
      ['pointer', widget],
      ['second', widget],
      ['shared', widget],
      ['typed', widget + '$const'],
      ['value', widget],
      ['variable', widget],
    ]);
  });
});

describe('C++ factories returning a smart pointer', () => {
  const result = useFixture('cpp-smart-pointer-result', {
    'main.cpp': `#include <memory>
#include <optional>
struct Widget { void run(); void read(); void read() const; void reset(); };
template<class T> using Ref = std::shared_ptr<T>;
template<class T> using Raw = T*;
struct Gadget { void run(); };
template<class T> struct Proxy { Gadget* operator->(); };
template<class T> struct Plain { T value; };
namespace app { template<class T> struct shared_ptr { Gadget* operator->(); }; }
namespace api {
app::shared_ptr<Widget> own();
template<class T> Proxy<T> proxy();
template<class T> Plain<T> value();
template<class T> std::unique_ptr<T> unique();
template<class T> std::shared_ptr<T> shared();
template<class T> Ref<T> alias();
template<class T> Raw<T> raw();
template<class T> std::optional<T> optional();
template<class T> std::unique_ptr<T>* address();
std::unique_ptr<Widget> plain();
}
struct Factory { template<class T> static std::unique_ptr<T> make(); };
void unique() { auto p = api::unique<Widget>(); p->run(); }
void shared() { const auto p = api::shared<Widget>(); p->read(); }
void alias() { auto p = api::alias<Widget>(); p->run(); }
void raw() { auto p = api::raw<Widget>(); p->run(); }
void optional() { auto p = api::optional<Widget>(); p->read(); }
void constOptional() { const auto p = api::optional<Widget>(); p->read(); }
void plain() { auto p = api::plain(); p->run(); }
void member() { auto p = Factory::make<Widget>(); p->run(); }
void wrapper() { auto p = api::unique<Widget>(); p.reset(); }
void address() { auto p = api::address<Widget>(); p->reset(); }
void proxy() { auto p = api::proxy<Widget>(); p->run(); }
void own() { auto p = api::own(); p->run(); }
void noArrow() { auto p = api::value<Widget>(); p->run(); }`,
  });

  it('follows an arrow to the pointee but leaves members of the wrapper alone', () => {
    const run = 'Method:main.cpp:Widget.run#0';
    const members = memberCalls(result()).filter(([, target]) => target.includes(':Widget.'));
    expect(members).toEqual([
      ['alias', run],
      ['constOptional', 'Method:main.cpp:Widget.read#0$const'],
      ['member', run],
      ['optional', 'Method:main.cpp:Widget.read#0'],
      ['plain', run],
      ['raw', run],
      ['shared', 'Method:main.cpp:Widget.read#0'],
      ['unique', run],
    ]);
  });
});

describe('C++ value categories of a deduced return', () => {
  const result = useFixture('cpp-deduced-value-categories', {
    'main.cpp': `struct Item { void pick() &; void pick() &&; void pick() const &; };
namespace api {
template<class T> decltype(auto) reference() { static T x; T& r = x; return r; }
template<class T> decltype(auto) value() { T x; return x; }
template<class T> decltype(auto) constant() { static const T x{}; return x; }
template<class T> auto& autoReference() { static T x; return x; }
template<class T> const auto& constReference() { static T x; return x; }
template<class T> auto& constObject() { static const T x{}; return x; }
template<class T> auto copy() { static T x; T& r = x; return r; }
template<class T> auto&& forwarding() { static T x; return x; }
template<class T> const auto constCopy() { return T{}; }
template<class T> const auto* constPointer() { static T x; T* p = &x; return p; }
template<class T> auto trailing() -> decltype(auto) { static T x; T& r = x; return r; }
}
void reference() { api::reference<Item>().pick(); }
void value() { api::value<Item>().pick(); }
void constant() { api::constant<Item>().pick(); }
void autoReference() { api::autoReference<Item>().pick(); }
void constReference() { api::constReference<Item>().pick(); }
void constObject() { api::constObject<Item>().pick(); }
void copy() { api::copy<Item>().pick(); }
void forwarding() { api::forwarding<Item>().pick(); }
void constCopy() { api::constCopy<Item>().pick(); }
void constPointer() { api::constPointer<Item>()->pick(); }
void trailing() { api::trailing<Item>().pick(); }`,
  });

  it('keeps the reference and const of the returned type', () => {
    const pick = 'Method:main.cpp:Item.pick#0~receiver:';
    expect(memberCalls(result())).toEqual([
      ['autoReference', pick + 'none-lvalue'],
      ['constCopy', pick + 'const-lvalue'],
      ['constObject', pick + 'const-lvalue'],
      ['constPointer', pick + 'const-lvalue'],
      ['constReference', pick + 'const-lvalue'],
      ['constant', pick + 'const-lvalue'],
      ['copy', pick + 'none-rvalue'],
      ['forwarding', pick + 'none-lvalue'],
      ['reference', pick + 'none-lvalue'],
      ['trailing', pick + 'none-lvalue'],
      ['value', pick + 'none-rvalue'],
    ]);
  });
});

describe('C++ members behind a standard factory', () => {
  const standard = `namespace std {
template<class T> struct unique_ptr { unique_ptr(T*); void reset(); T* operator->(); };
template<class T> struct optional { optional(T); void reset(); T* operator->(); };
template<class T> unique_ptr<T> make_unique();
template<class T> optional<T> make_optional();
}`;
  const source = `struct Cat { void meow(); };
struct Dog { void bark(); void reset(); Dog* next; Cat cat; Cat& kitty(); Cat* pointer(); };
namespace other { using Pet = Dog; }
void field() { auto p = std::make_unique<Dog>(); p->next->bark(); }
void twoFields() { auto p = std::make_unique<Dog>(); p->next->next->bark(); }
void object() { auto p = std::make_unique<Dog>(); p->cat.meow(); }
void method() { auto p = std::make_unique<Dog>(); p->kitty().meow(); }
void pointer() { auto p = std::make_unique<Dog>(); p->pointer()->meow(); }
void constructed() { auto p = std::unique_ptr<Dog>(new Dog); p->next->bark(); }
void optional() { auto p = std::make_optional<Dog>(); p->next->bark(); }
void stored() { auto p = std::make_unique<Dog>(); auto q = p->next; q->bark(); }
void named() { auto p = std::make_unique<other::Pet>(); p->next->bark(); }
void element() { auto p = std::make_unique<Dog>(); p->reset(); }
void wrapper() { auto p = std::optional<Dog>(Dog{}); p.reset(); }
void smart() { auto p = std::unique_ptr<Dog>(new Dog); p.reset(); }`;
  const unknown = useFixture('cpp-factory-chains', {
    'main.cpp': '#include <memory>\n#include <optional>\n' + source,
  });
  const indexed = useFixture('cpp-indexed-factory-chains', {
    'std.h': standard,
    'main.cpp': '#include "std.h"\n' + source,
  });
  const last = (result: PipelineResult) =>
    memberCalls(result)
      .map(([caller, target]) => [caller, target.replace(/^Method:|#.*/g, '')])
      .filter(([, target]) => !/\.(?:kitty|pointer)$/.test(target));
  const bark = 'main.cpp:Dog.bark';
  const meow = 'main.cpp:Cat.meow';
  const chains = [
    ['constructed', bark],
    ['element', 'main.cpp:Dog.reset'],
    ['field', bark],
    ['method', meow],
    ['named', bark],
    ['object', meow],
    ['optional', bark],
    ['pointer', meow],
    ['stored', bark],
    ['twoFields', bark],
  ];

  it('follows each step of a chain', () => {
    expect(last(unknown())).toEqual(chains);
  });

  it('reaches the wrapper itself through a dot', () => {
    expect(last(indexed())).toEqual(
      [
        ...chains,
        ['smart', 'std.h:std.unique_ptr.reset'],
        ['wrapper', 'std.h:std.optional.reset'],
      ].sort(),
    );
  });
});
