#include <type_traits>

template<class T, std::enable_if_t<std::is_reference_v<T>, int> = 0>
constexpr int byValue(T) { return 1; }
template<class T, std::enable_if_t<std::is_integral_v<T>, int> = 0>
constexpr int byValue(T) { return 2; }

constexpr int fromReference(int& r) { return byValue(r); }
constexpr int fromValue(int n) { return byValue(n); }
constexpr int explicitReference(int& r) { return byValue<int&>(r); }
constexpr bool verify() {
    int n = 0;
    return fromReference(n) == 2 && fromValue(n) == 2 && explicitReference(n) == 1;
}
static_assert(verify());

template<class T, std::enable_if_t<std::is_const_v<T>, int> = 0>
void qualifierOnly(T) {}
template<class T, std::enable_if_t<std::is_volatile_v<T>, int> = 0>
void qualifierOnly(T) {}

// Neither qualifier survives deduction through a by-value parameter.
void rejected() {
    const int c = 0;
    volatile int v = 0;
    qualifierOnly(c);
    qualifierOnly(v);
}
