import { checkCalls } from '../../../support/marked-calls.js';

checkCalls(
  'C++ bases and class names with specializations',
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
);

checkCalls(
  'C++ bases that are nested in a specialization',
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
);

checkCalls(
  'C++ bases in an unnamed namespace',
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
);

checkCalls(
  'C++ using declarations that name one of several instances',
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
);
