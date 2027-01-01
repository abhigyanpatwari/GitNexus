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
