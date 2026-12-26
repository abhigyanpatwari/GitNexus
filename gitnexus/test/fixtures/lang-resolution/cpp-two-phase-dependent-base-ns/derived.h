#pragma once

#include "base.h"

namespace geom {

template<class T>
struct Derived : Base<T> {
  // The free function is visible when the template is defined.
  void g() {
    compute();
  }
  void qualified() {
    this->compute();
  }
  // Neither bare name below is declared outside the dependent base.
  void missing() {
    memberOnly();
  }
  int h() {
    return area;
  }
};

} // namespace geom
