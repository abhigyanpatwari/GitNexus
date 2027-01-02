#include <type_traits>
using namespace std;

template <class T> std::enable_if_t<std::is_integral<T>::value> kind(T value);
template <class T> std::enable_if_t<std::is_floating_point<T>::value> kind(T value);
template <class T> std::enable_if_t<is_integral<T>::value> kind(T value) {}
template <class T> std::enable_if_t<is_floating_point<T>::value> kind(T value) {}

void integralKind() { kind(1); }
void floatingKind() { kind(1.5); }
