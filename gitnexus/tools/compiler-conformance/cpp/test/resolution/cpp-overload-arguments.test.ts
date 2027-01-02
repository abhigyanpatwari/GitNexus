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
