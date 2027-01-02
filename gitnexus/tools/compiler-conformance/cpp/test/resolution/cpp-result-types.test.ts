import { it } from '../../../support/fixtures.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

it('C++ casts and factories of the standard library', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <any>
#include <bit>
#include <memory>
#include <variant>
struct Cat {
  void run() {} // cat
};
struct Dog {
  void run() {} // dog
  void run() const {} // const dog
  void reset() {} // dog reset
  virtual ~Dog() {}
};
struct Puppy : Dog {
  void nap() {} // nap
};
struct Bits {
  int value;
  void show() {} // bits
};
void any(std::any a) { auto d = std::any_cast<Dog>(a); d.run(); }
void anyPointer(std::any a) { auto d = std::any_cast<Dog*>(a); d->run(); }
void held(std::variant<Cat, Dog> v) { auto d = std::get<Dog>(v); d.run(); }
void heldPointer(std::variant<Cat, Dog> v) { auto d = std::get_if<Dog>(&v); d->reset(); }
void bits(int x) { auto b = std::bit_cast<Bits>(x); b.show(); }
void shared(std::shared_ptr<Dog> a) { auto p = std::dynamic_pointer_cast<Puppy>(a); p->nap(); }
void readonly(std::shared_ptr<Dog> a) { auto p = std::static_pointer_cast<const Dog>(a); p->run(); }
void pointee() { auto p = std::make_shared<Dog>(); p->reset(); }
void wrapper() { auto p = std::make_shared<Dog>(); p.reset(); }`,
    },
    [
      'any -> dog',
      'anyPointer -> dog',
      'bits -> bits',
      'held -> dog',
      'heldPointer -> dog reset',
      'pointee -> dog reset',
      'readonly -> const dog',
      'shared -> nap',
    ],
  ));

it('C++ factories guarded by enable_if', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
struct Dog {
  void run() {} // dog
};
namespace lib {
template <class T> std::enable_if_t<std::is_class_v<T>, T*> make() { return nullptr; } // make
template <class T> typename std::enable_if<true, T>::type value() { return T(); } // value
}
void pointer() { auto p = lib::make<Dog>(); p->run(); }
void object() { auto v = lib::value<Dog>(); v.run(); }`,
    },
    ['object -> dog', 'object -> value', 'pointer -> dog', 'pointer -> make'],
  ));

it('C++ results deduced from a function body', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Dog {
  void run() {} // dog
  void reset() {} // dog reset
};
namespace lib {
template <class T> struct Ref {
  Ref(T*) {} // Ref
  T* operator->() const { return nullptr; }
  void reset() {} // ref reset
};
template <class T> auto fresh(T* p) { return Ref<T>(p); } // fresh
template <class T> T* raw() { return nullptr; } // raw
template <class T> auto stored() { auto p = raw<T>(); return p; } // stored
template <class T> auto cast(void* p) { return static_cast<T*>(p); } // cast
template <class T> auto nested() { auto f = [] { return 1; }; return T(); } // nested
}
void pointee() { auto p = lib::Ref<Dog>(new Dog); p->reset(); }
void wrapper() { auto p = lib::Ref<Dog>(new Dog); p.reset(); }
void factory(Dog* d) { auto p = lib::fresh<Dog>(d); p->run(); }
void variable() { auto p = lib::stored<Dog>(); p->run(); }
void casted(void* v) { auto p = lib::cast<Dog>(v); p->run(); }
void lambda() { auto d = lib::nested<Dog>(); d.run(); }`,
    },
    [
      'casted -> cast',
      'casted -> dog',
      'factory -> dog',
      'factory -> fresh',
      'lambda -> dog',
      'lambda -> nested',
      'pointee -> Dog',
      'pointee -> dog reset',
      'stored -> raw',
      'variable -> dog',
      'variable -> stored',
      'wrapper -> Dog',
      'wrapper -> ref reset',
    ],
  ));

it('C++ arrows on constant and mutable wrappers', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Dog {
  void run() {} // dog
  void run() const {} // const dog
};
namespace lib {
struct Ref {
  Dog* operator->() { return nullptr; }
  const Dog* operator->() const { return nullptr; }
  void run() {} // ref
};
const Ref& fixed();
Ref& open();
const Ref temporary();
template <class T> struct Ptr {
  T* operator->() { return nullptr; }
  void run() {} // ptr
};
template <class T> Ptr<T> make() { return {}; } // make
}
void constant() { lib::fixed()->run(); }
void mutableObject() { lib::open()->run(); }
void copied() { auto r = lib::fixed(); r->run(); }
void constTemporary() { lib::temporary()->run(); }
void templated() { lib::make<Dog>()->run(); }`,
    },
    [
      'constTemporary -> const dog',
      'constTemporary -> temporary',
      'constant -> const dog',
      'constant -> fixed',
      'copied -> dog',
      'copied -> fixed',
      'mutableObject -> dog',
      'mutableObject -> open',
      'templated -> dog',
      'templated -> make',
    ],
  ));

// The holder is unknown here, so the call must not go to its template argument.
it('C++ factories from a file that is not indexed', () =>
  assertMarkedCalls(
    {
      'api.def': `template <class T> struct Holder { void run() {} };
template <class T> Holder<T> hold() { return {}; }`,
      'main.cpp': `#include "api.def"
struct User {
  void run() {} // user
};
void global() { ::hold<User>().run(); }`,
    },
    [],
  ));

it('C++ arrow operators that return a reference or a template', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Dog {
  void run() {} // dog
};
struct Proxy { Dog* d; Dog* operator->() { return d; } };
template <class T> struct Ptr { T* d; T* operator->() { return d; } };
struct ByReference { Proxy p; Proxy& operator->() { return p; } };
struct ToPointer { Dog* d; Dog* const& operator->() { return d; } };
struct Trailing { Ptr<Dog> p; auto operator->() -> Ptr<Dog> { return p; } };
namespace n {
ByReference byReference() { return {}; } // by reference
ToPointer toPointer() { return {}; } // to pointer
Trailing trailing() { return {}; } // trailing
}
void first() { n::byReference()->run(); }
void second() { n::toPointer()->run(); }
void third() { n::trailing()->run(); }`,
    },
    [
      'first -> by reference',
      'first -> dog',
      'second -> dog',
      'second -> to pointer',
      'third -> dog',
      'third -> trailing',
    ],
  ));

it('C++ arrow operators with qualifiers', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Dog {
  void run() {} // dog
  void run() const {} // const dog
  void run() volatile {} // volatile dog
};
struct Cat {
  void run() {} // cat
};
struct Volatile { volatile Dog* operator->(); };
struct Trailing { auto operator->() -> const Dog*; };
struct Both {
  Dog* operator->() &;
  Cat* operator->() &&;
};
struct Swapped {
  Cat* operator->() &&;
  Dog* operator->() const&;
};
struct Value { Both operator->(); };
struct Reference { Both& operator->(); };
namespace n {
template <class T> T make();
template <class T> T& get();
}
void isVolatile() { n::make<Volatile>()->run(); }
void isTrailing() { n::make<Trailing>()->run(); }
void temporary() { n::make<Both>()->run(); }
void reference() { n::get<Both>()->run(); }
void variable() { auto x = n::make<Both>(); x->run(); }
void swapped() { n::make<Swapped>()->run(); }
void byValue() { n::make<Value>()->run(); }
void byReference() { n::make<Reference>()->run(); }`,
    },
    [
      'byReference -> dog',
      'byReference -> make',
      'byValue -> cat',
      'byValue -> make',
      'isTrailing -> const dog',
      'isTrailing -> make',
      'isVolatile -> make',
      'isVolatile -> volatile dog',
      'reference -> dog',
      'reference -> get',
      'swapped -> cat',
      'swapped -> make',
      'temporary -> cat',
      'temporary -> make',
      'variable -> dog',
      'variable -> make',
    ],
  ));

it('C++ results of type transformations', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
struct Dog {
  void run() {} // mutable
  void run() const {} // constant
};
template <class T> struct Box {
  void run() {} // box
};
template <class T> using remove_cv_t = Box<T>;
namespace n {
template <class T> std::remove_const_t<T> unconst(T&);
template <class T> std::add_const_t<T> added(T&);
template <class T> typename std::decay<T>::type decayed(T&);
template <class T> std::add_lvalue_reference_t<T> reference(T&);
template <class T> std::remove_const_t<T&> kept(T&);
template <class T> remove_cv_t<T> own(T&);
}
void viaUnconst(const Dog d) { n::unconst<const Dog>(d).run(); }
void viaAdded(Dog d) { n::added<Dog>(d).run(); }
void viaDecayed(const Dog d) { n::decayed<const Dog>(d).run(); }
void viaReference(const Dog d) { n::reference<const Dog>(d).run(); }
void viaKept(const Dog d) { n::kept<const Dog>(d).run(); }
void viaOwn(Dog d) { n::own<Dog>(d).run(); }`,
    },
    [
      'viaAdded -> added',
      'viaAdded -> constant',
      'viaDecayed -> decayed',
      'viaDecayed -> mutable',
      'viaKept -> constant',
      'viaKept -> kept',
      'viaOwn -> box',
      'viaOwn -> own',
      'viaReference -> constant',
      'viaReference -> reference',
      'viaUnconst -> mutable',
      'viaUnconst -> unconst',
    ],
  ));

// A conversion names the type of its argument first. Two classes can be the result of
// second(), so it has no known type.
it('C++ templates of another library with several type arguments', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <ext/convert.h>
struct Dog {
  void run() {} // dog
};
struct Cat {
  void run() {} // cat
};
struct Kennel { Dog dog; };
void converted(Dog dog) { auto cat = ext::convert<Dog, Cat>(dog); cat.run(); }
void element(Dog* dog) { auto cat = ext::convert<Dog, Cat>(*dog); cat.run(); }
void member(Kennel kennel) { auto cat = ext::convert<Dog, Cat>(kennel.dog); cat.run(); }
void found() { auto cat = ext::lookup<int, Cat>(1); cat.run(); }
void either() { auto pair = ext::second<Dog, Cat>(); pair.run(); }`,
    },
    ['converted -> cat', 'element -> cat', 'found -> cat', 'member -> cat'],
  ));

// get_if() returns a pointer to a const object here. The type of its argument is not
// known, so the call that depends on it stays open.
it('C++ pointers into an object of a library type', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <variant>
struct Dog {
  void run() {} // mutable
  void run() const {} // constant
  void stop() const {} // stop
};
void dog(const std::variant<Dog, int>& value) {
  auto found = std::get_if<Dog>(&value);
  found->run();
  found->stop();
}`,
    },
    ['dog -> stop'],
  ));

it('C++ overloads with different default results', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <ext/values.h>
struct Dog {
  void run() {} // dog
};
struct Cat {
  void run() {} // cat
};
namespace n {
template <class T = Dog> T* make(int) { return nullptr; } // int
template <class T = Cat> T* make(float) { return nullptr; } // float
}
void number() { n::make(1)->run(); }
void real() { n::make(1.f)->run(); }
void unknown() { n::make(ext::value())->run(); }`,
    },
    ['number -> dog', 'number -> int', 'real -> cat', 'real -> float'],
  ));

it('C++ casts of a pointer to a std::any', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <any>
struct Dog {
  void run() {} // dog
  void run() const {} // const dog
};
struct _cat {
  void run() {} // cat
};
void pointer(std::any *a) { auto p = std::any_cast<Dog>(a); p->run(); }
void readonly(const std::any *a) { auto p = std::any_cast<Dog>(a); p->run(); }
void underscore(std::any a) { auto p = std::any_cast<_cat>(a); p.run(); }`,
    },
    ['pointer -> dog', 'readonly -> const dog', 'underscore -> cat'],
  ));

it('C++ arrays from a standard factory', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <memory>
struct Dog {
  void run() {} // dog
  void run() const {} // const dog
};
void unique() { auto dogs = std::make_unique<Dog[]>(3); dogs[0].run(); }
void shared() { auto dogs = std::make_shared<Dog[3]>(); dogs[1].run(); }
void readonly() { auto dogs = std::make_unique<const Dog[]>(3); dogs[0].run(); }
void constantPointer() { const auto dogs = std::make_unique<Dog[]>(3); dogs[0].run(); }
void single() { auto dog = std::make_unique<Dog>(); dog->run(); }`,
    },
    [
      'constantPointer -> dog',
      'readonly -> const dog',
      'shared -> dog',
      'single -> dog',
      'unique -> dog',
    ],
  ));

// The compiler calls the operator whose constraint holds. The analyzer does not evaluate
// it, so it only links if every operator leads to the same class.
it('C++ arrow operators with a constraint', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Dog {
  void run() {} // dog
};
struct Cat {
  void run() {} // cat
};
namespace lib {
template <class T, bool B> struct Either {
  T *operator->() requires B { return nullptr; }
  Cat *operator->() requires(!B) { return nullptr; }
};
template <class T> struct Same {
  T *operator->() requires(sizeof(T) > 1) { return nullptr; }
  T *operator->() { return nullptr; }
};
template <class T> Either<T, false> other() { return {}; } // other
template <class T> Same<T> same() { return {}; } // same
}
void open() { lib::other<Dog>()->run(); }
void known() { lib::same<Dog>()->run(); }`,
    },
    ['known -> dog', 'known -> same', 'open -> other'],
  ));
