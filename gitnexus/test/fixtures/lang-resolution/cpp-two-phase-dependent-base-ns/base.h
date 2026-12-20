#pragma once

namespace geom {

template<class T>
struct Base {
  void compute();
  void memberOnly();
  int area;
};

// Unqualified lookup in a reopened geom can find this free function.
void compute();

} // namespace geom
