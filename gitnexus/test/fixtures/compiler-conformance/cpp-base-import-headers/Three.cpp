#include "Forward.hpp"
template<class T> struct Three : Base<T> { using Base<T>::read; };
void third(Three<int>& d) { d.read(); }
void threeQualified(Three<int>& d) { d.Base<int>::read(); }
