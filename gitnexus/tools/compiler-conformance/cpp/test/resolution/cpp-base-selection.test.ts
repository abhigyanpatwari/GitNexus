import { it } from '../../../support/fixtures.js';
import { assertMarkedCalls } from '../../../support/marked-calls.js';

it('C++ bases and class names with specializations', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <class T, bool B> struct List {
  void run() {} // primary
};
template <class T> struct List<T, true> {
  void run() {} // specialized
};
struct On : List<int, true> {};
struct Off : List<int, false> {};
void on(On& d) { d.run(); }
void off(Off& d) { d.run(); }
template <class T> struct Box {
  void go() {} // any box
};
template <> struct Box<int> {
  void go() {} // int box
};
struct Derived : Box<int> { void named() { Derived::Box::go(); } };
void path(Derived& d) { d.Box::go(); }`,
    },
    ['named -> int box', 'off -> primary', 'on -> specialized', 'path -> int box'],
  ));

it('C++ bases that are nested in a specialization', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <class T> struct Outer;
template <> struct Outer<int> {
  struct Inner {
    void run() {} // int
  };
};
template <class T> struct Other {
  struct Inner {
    void run() {} // any
  };
};
template <> struct Other<int> {
  struct Inner {
    void run() {} // other int
  };
};
struct First : Outer<int>::Inner {};
struct Second : Other<int>::Inner {};
void first(First& d) { d.run(); }
void second(Second& d) { d.run(); }`,
    },
    ['first -> int', 'second -> other int'],
  ));

it('C++ bases in an unnamed namespace', () =>
  assertMarkedCalls(
    {
      'base.h': `#pragma once
namespace m {
struct Base {
  void run() {} // m
};
}
struct Base {
  void run() {} // global
};`,
      'main.cpp': `#include "base.h"
namespace n {
namespace {
struct Base {
  void run() {} // unnamed
};
}
struct Derived : Base {};
}
void near(n::Derived& d) { d.run(); }`,
    },
    ['near -> unnamed'],
  ));

it('C++ using declarations that name one of several instances', () =>
  assertMarkedCalls(
    {
      'main.cpp': `struct A {
  void run() {} // a
};
struct B {
  void run() {} // b
};
template <class T, class U = int> struct Box {
  using Value = A;
  void go() {} // any box
};
template <> struct Box<int> {
  using Value = B;
  Box(int) {}
  void go() {} // int box
};
struct First : Box<int>, Box<char> {
  using Box<int>::go;
  using Box<int>::Value;
};
struct Second : Box<int>, Box<char> {
  using Box<char>::go;
  using Box<char>::Value;
};
struct Middle : Box<int> {};
struct Last : Middle, Box<char> {
  using Box<int, int>::go;
};
void first(First& d) { d.go(); }
void firstType(First::Value v) { v.run(); }
void second(Second& d) { d.go(); }
void secondType(Second::Value v) { v.run(); }
void middle(Middle& d) { d.go(); }
void last(Last& d) { d.go(); }`,
    },
    [
      'first -> int box',
      'firstType -> b',
      'last -> int box',
      'middle -> int box',
      'second -> any box',
      'secondType -> a',
    ],
  ));

it('C++ bases that are nested in an instance of a template', () =>
  assertMarkedCalls(
    {
      'main.cpp': `namespace n {
template <class T> struct Outer {
  template <class U> struct Base {
    void run() {} // any
  };
};
template <> struct Outer<int> {
  template <class U> struct Base {
    void run() {} // int
  };
};
template <class T> struct Inside : Outer<int>::Base<T> {};
}
template <class T> struct Special : n::Outer<int>::Base<T> {};
template <class T> struct Primary : n::Outer<char>::Base<T> {};
template <bool B, class T> struct Flag {
  struct Base {
    void run() {} // flag
  };
};
struct Compared : Flag<(2 > 1), int>::Base {};
void inside(n::Inside<int>& d) { d.run(); }
void special(Special<int>& d) { d.run(); }
void primary(Primary<int>& d) { d.run(); }
void compared(Compared& d) { d.run(); }`,
    },
    ['compared -> flag', 'inside -> int', 'primary -> any', 'special -> int'],
  ));

it('C++ specializations for a number that is written in another way', () =>
  assertMarkedCalls(
    {
      'main.cpp': `#include <cstddef>
template <std::size_t N> struct Count {
  void run() {} // any count
};
template <> struct Count<1> {
  void run() {} // one
};
template <int N> struct Size {
  void run() {} // any size
};
template <> struct Size<4> {
  void run() {} // four
};
template <int A, int B> struct Pair {
  void run() {} // any pair
};
template <> struct Pair<sizeof(long), sizeof(unsigned long)> {
  void run() {} // equal pair
};
struct One : Count<1u> {};
struct Two : Count<2u> {};
struct Different : Pair<4, 8> {};
void one(One& d) { d.run(); }
void two(Two& d) { d.run(); }
void fixed() { Size<sizeof(int unsigned)> s; s.run(); }
void different(Different& d) { d.run(); }`,
    },
    ['different -> any pair', 'fixed -> four', 'one -> one', 'two -> any count'],
  ));

it('C++ sizes as arguments of an auto parameter', () =>
  assertMarkedCalls(
    {
      'main.cpp': `template <auto N> struct Deduced {
  void run() {} // any deduced
};
template <> struct Deduced<sizeof(long)> {
  void run() {} // size
};
template <int N> struct Fixed {
  void run() {} // any fixed
};
template <> struct Fixed<sizeof(long)> {
  void run() {} // width
};
void isInt() { Deduced<8> d; d.run(); }
void isSize() { Deduced<sizeof(long)> d; d.run(); }
void mayBeSize() { Deduced<8ul> d; d.run(); }
void mayBeWidth() { Fixed<8> d; d.run(); }
void isOther() { Fixed<3> d; d.run(); }`,
    },
    ['isInt -> any deduced', 'isOther -> any fixed', 'isSize -> size'],
  ));
