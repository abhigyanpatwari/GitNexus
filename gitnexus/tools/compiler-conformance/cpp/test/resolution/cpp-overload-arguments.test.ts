import { it } from '../../../support/fixtures.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

it('C++ explicit pointer arguments', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Tool {
  template <class T> void use(T) {} // value
  template <class T> void use(T*) {} // pointer
};
void exact(int* p) { Tool t; t.use<int*>(p); }
void deep(int** p) { Tool t; t.use<int*>(p); }
void plain(int* p) { Tool t; t.use<int>(p); }`,
    },
    ['deep -> pointer', 'exact -> value', 'plain -> pointer'],
  ));

it('C++ constexpr arrays', () =>
  assertMarkedCalls(
    {
      'main.cpp': `void read(const int*) {} // const
void read(int*) {} // mutable
constexpr int global[3] = {1, 2, 3};
void wide() { read(global); }
void local() { constexpr int b[2] = {1, 2}; read(b); }
void open() { int b[2] = {1, 2}; read(b); }`,
    },
    ['local -> const', 'open -> mutable', 'wide -> const'],
  ));

it('C++ aliases in parameter types', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct A {};
struct B {};
using Same = A;
template <class T> struct Box {};
using Ints = Box<int>;
typedef Box<char> Chars;
void value(Same) {} // alias
void value(B) {} // other
void fixed(const Box<int>&) {} // const ints
void fixed(Ints&) {} // ints
void kinds(const Box<int>&) {} // int box
void kinds(Chars&) {} // char box
void direct(A a) { value(a); }
void other(B b) { value(b); }
void same(Box<int> b) { fixed(b); }
void constant(const Ints b) { fixed(b); }
void ints(Ints b) { kinds(b); }
void chars(Box<char> b) { kinds(b); }`,
    },
    [
      'chars -> char box',
      'constant -> const ints',
      'direct -> alias',
      'ints -> int box',
      'other -> other',
      'same -> ints',
    ],
  ));

it('C++ member templates guarded by their return type', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
struct Tool {
  template <class T> std::enable_if_t<std::is_integral_v<T>> use(T) {} // integral
  template <class T> std::enable_if_t<!std::is_integral_v<T>> use(T) {} // not integral
  template <class T> static std::enable_if_t<std::is_integral_v<T>> make(T); // integral prototype
  template <class T> static std::enable_if_t<std::is_floating_point_v<T>> make(T); // floating prototype
};
template <class T> std::enable_if_t<std::is_integral_v<T>> Tool::make(T) {} // static integral
template <class T> std::enable_if_t<std::is_floating_point_v<T>> Tool::make(T) {} // static floating
void whole(Tool t) { t.use(1); }
void fraction(Tool t) { t.use(1.5); }
void fixed() { Tool::make(1); }
void floating() { Tool::make(1.5); }`,
    },
    [
      'fixed -> integral prototype',
      'floating -> floating prototype',
      'fraction -> not integral',
      'whole -> integral',
    ],
  ));

it('C++ traits of arrays', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
template <class T> std::enable_if_t<std::is_pointer_v<T>> read(const T&) {} // pointer
template <class T> std::enable_if_t<!std::is_pointer_v<T>> read(const T&) {} // not a pointer
template <class T> std::enable_if_t<std::is_pointer_v<T>> take(T) {} // decayed
template <class T> std::enable_if_t<!std::is_pointer_v<T>> take(T) {} // not decayed
void text() { read("abc"); }
void array() { int a[3]; read(a); }
void pointer(int* p) { read(p); }
void textValue() { take("abc"); }
void arrayValue() { int a[3]; take(a); }`,
    },
    [
      'array -> not a pointer',
      'arrayValue -> decayed',
      'pointer -> pointer',
      'text -> not a pointer',
      'textValue -> decayed',
    ],
  ));

it('C++ constructors next to constructor templates', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Box {
  Box(int) {} // constructor
  template <class T = void> Box(int) {} // template
};
void take(Box) {} // box
void take(...) {} // anything
void convert() { take(1); }`,
    },
    ['convert -> box'],
  ));

it('C++ aliases of a namespace in parameter types', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace a {
struct Value;
using Alias = Value;
void take(Alias*) {} // alias
void take(int*) {} // number
}
namespace b {
struct First {};
using Same = First;
void take(Same*) {} // b
void take(int*) {} // b number
}
namespace c {
struct Second {};
using Same = Second;
void take(Same*) {} // c
void take(int*) {} // c number
}
void viaAlias(a::Alias* v) { a::take(v); }
void viaClass(a::Value* v) { a::take(v); }
void viaB(b::Same* v) { b::take(v); }
void viaC(c::Same* v) { c::take(v); }`,
    },
    ['viaAlias -> alias', 'viaB -> b', 'viaC -> c', 'viaClass -> alias'],
  ));

it('C++ is_same of two aliases', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
using a_t = int;
using b_t = long;
template <class T, class U> requires (!std::is_same_v<T, U>) void pair(T, U) {} // different
template <class T, class U> requires (std::is_same_v<T, U>) void pair(T, U) {} // equal
void mixed(a_t a, b_t b) { pair(a, b); }
void same(a_t a, a_t b) { pair(a, b); }`,
    },
    ['same -> equal'],
  ));

it('C++ aliases that share their name with a class', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace a {
struct Value {};
using Alias = Value;
void take(Alias*) {} // alias
void take(int*) {} // number
}
namespace b {
struct Alias {};
void take(Alias*) {} // class
void take(int*) {} // b number
}
void viaAlias(a::Alias* v) { a::take(v); }
void viaClass(b::Alias* v) { b::take(v); }`,
    },
    ['viaAlias -> alias', 'viaClass -> class'],
  ));

it('C++ versions of enable_if in two namespaces', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <type_traits>
namespace a {
template <bool, class T> struct enable_if { using type = T; };
template <class T> typename enable_if<std::is_pointer<T>::value, int>::type pick(T) { return 1; } // any
}
namespace b {
template <bool, class T> struct enable_if {};
template <class T> struct enable_if<true, T> { using type = T; };
template <class T> typename enable_if<std::is_pointer<T>::value, int>::type pick(T) { return 1; } // pointer
template <class T> typename enable_if<!std::is_pointer<T>::value, int>::type pick(T) { return 2; } // other
}
void accepted() { a::pick(1); }
void removed() { b::pick(1); }`,
    },
    ['accepted -> any', 'removed -> other'],
  ));

it('C++ strings passed as views', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <string>
#include <string_view>
void take(std::u16string_view) {} // view
void take(...) {} // anything
void call(std::u16string s) { take(s); }`,
    },
    ['call -> view'],
  ));

it('C++ conversions whose constraint can be false', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <bool B> struct Source {
  operator int() const requires(B) { return 1; }
};
void open(long) {} // number
void open(...) {} // anything
void only(long) {} // only
void nearest(int) {} // nearest
void nearest(long) {} // other
void undecided() { open(Source<false>{}); }
void single() { only(Source<true>{}); }
void shared() { nearest(Source<true>{}); }`,
    },
    ['shared -> nearest', 'single -> only'],
  ));

it('C++ template instances next to a parameter they convert to', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct Base {};
template <class T, class Mode = int> struct Box { operator int() const { return 1; } };
template <class... Args> struct Signal { operator bool() const { return true; } };
template <class T> struct Derived : Base {};
template <class T> void one(const Box<T>&) {} // one box
void one(long) {} // one number
template <class T, class Mode> void all(Box<T, Mode>) {} // all boxes
void all(...) {} // all others
template <class... Args> void pack(Signal<Args...>) {} // signal
void pack(bool) {} // flag
template <class T> void base(Derived<T>) {} // derived
void base(Base) {} // base
void defaulted() { one(Box<int>{}); }
void replaced() { one(Box<int, char>{}); }
void both() { all(Box<int, char>{}); all(Box<int>{}); }
void signals() { pack(Signal<int, char>{}); pack(Signal<>{}); }
void hierarchy() { base(Derived<int>{}); }`,
    },
    ['both -> all boxes', 'defaulted -> one box', 'hierarchy -> derived', 'signals -> signal'],
  ));

// The argument of sized() is an array, which also converts to a pointer. That call stays
// open.
it('C++ overloads that take an array by reference', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <class T, int N> int length(T (&)[N]) { return N; } // array
int length(const char* text) { return 0; } // text
int sized() { int values[3]; return length(values); }
int literal() { return length("x"); }
int pointer(const char* text) { return length(text); }`,
    },
    ['literal -> text', 'pointer -> text'],
  ));

// The compiler takes the template for a char, because it needs no conversion. The type
// of T is not compared here, so that call stays open.
it('C++ member templates next to a parameter of their class', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <class T> struct Base {
  template <class U> void take(U) {} // any
  void take(T) {} // own
};
void number(Base<int> base) { base.take(1); }
void character(Base<int> base) { base.take('c'); }`,
    },
    ['number -> own'],
  ));

// ext::T is a class of the library and no template parameter. Which overload takes the box
// depends on that library, so both calls stay open.
it('C++ type names of a library that templates also use', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <library.h>
template <class T> struct Box {};
void take(Box<ext::T>, int) {} // first
void take(Box<ext::U>, long) {} // second
void same(Box<ext::U> box, int i) { take(box, i); }
void other(Box<ext::T> box, long i) { take(box, i); }`,
    },
    [],
  ));
