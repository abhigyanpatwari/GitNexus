#include "Base.hpp"
namespace Pick = Right;
#include "Import.hpp"
template<class T> struct Two : Base<T> {};
void second(Two<int>& d) { d.read(); }
void twoQualified(Two<int>& d) { d.Base<int>::read(); }
