#include "Choice.hpp"
using Preferred::Base;
template<class T> struct Four : Base<T> {};
void fourth(Four<int>& d) { d.read(); }
void fourQualified(Four<int>& d) { d.Base<int>::read(); }
