#include <type_traits>

// This enable_if has a type for every condition.
namespace always {
template <bool Condition, class T> struct enable_if {
  using type = T;
};
template <class T> struct enable_if<true, T> {
  using type = T;
};
template <class T> typename enable_if<std::is_integral<T>::value, int>::type take(T value);
} // namespace always

void otherNumber() { always::take(1.5); }
void wholeNumber() { always::take(1); }
