#pragma once

// Only these declarations have the default arguments.
namespace lib {
template <class T, class A = long> class List;
template <class K, class V, class H = long, class E = char> struct Map;
template <class T, class A = long> struct Ring;
template <class T = void, class Enable = void> struct Serializer;
template <class Text = char, class Number = long> class Document;
template <template <class, class> class Object = List> class Tree;
template <class T> struct Allocator {};
template <class T, class A = Allocator<T>> class Buffer;
using IntBuffer = Buffer<int>;
} // namespace lib
