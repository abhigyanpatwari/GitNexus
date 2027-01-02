#pragma once
#include "containers_fwd.hpp"

namespace lib {
template <class T, class A> class List {
public:
  void push(T value);
  int size() const;
  static List make();
  static int capacity();
};
template <class K, class V, class H, class E> struct Map {
  static Map of(K key, V value);
  void put(K key, V value);
};
template <class T, class A> struct Ring {
  void spin();
};
template <class T> struct Ring<T, long> {
  void spin();
};
template <class T, class Enable> struct Serializer {
  static void write(T value);
};
template <> struct Serializer<char> {
  static void write(char value);
};
template <class Text, class Number> class Document {
public:
  static Document parse(const char *text);
  int dump() const;
};
using Json = Document<>;
template <template <class, class> class Object> class Tree {
public:
  static Tree parse(const char *text);
};
template <class X, class Y> class Buffer {
public:
  static void reset();
  void fill();
};
template <> class Buffer<int> {
public:
  static void reset();
  void fill();
};
} // namespace lib
