#include <type_traits>

template <class T> concept Wide = sizeof(T) > 1;

template <class T> requires Wide<T> void named(T value);
template <class U> requires Wide<U> void named(U value) {}

template <class T> requires(sizeof(T) > 1) void written(T value);
template <class U> requires(sizeof(U) > 1) void written(U value) {}

template <Wide T> void typed(T value);
template <Wide U> void typed(U value) {}

template <class T> requires std::is_integral_v<T> void split(T value);
template <class T> requires std::is_floating_point_v<T> void split(T value);

template <class T> std::enable_if_t<std::is_integral_v<T>> enabled(T value);
template <class U> std::enable_if_t<std::is_integral_v<U>> enabled(U value) {}

void namedConcept() { named(1); }
void writtenCondition() { written(1); }
void typedParameter() { typed(1); }
void integral() { split(1); }
void floating() { split(1.0); }
void enabledResult() { enabled(1); }

template <class U> requires std::is_integral_v<U> void split(U value) {}
template <class U> requires std::is_floating_point_v<U> void split(U value) {}
