#pragma once

// registry_impl.hpp includes nothing. Its calls see what this file declares.
namespace reg {
struct Handle {
  void open();
};
Handle acquire();
void log(int value);
template <class T> struct Traits {
  static void name();
};
template <> struct Traits<int> {
  static void name();
};
} // namespace reg

#include "registry_impl.hpp"
