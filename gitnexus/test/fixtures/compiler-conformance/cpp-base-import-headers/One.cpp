#include "Base.hpp"
namespace Pick = Left;
#include "Import.hpp"
template<class T> struct One : Base<T> {};
void first(One<int>& d) { d.read(); }
void oneQualified(One<int>& d) { d.Base<int>::read(); }
