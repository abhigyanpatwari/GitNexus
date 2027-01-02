// The parameters have names that the analyzer also uses for its own data.
struct Text {};

namespace num {
void put(int left, int right);
template <int base> void put(const Text &text, unsigned value);
template <int radix> void put(const Text &text, unsigned value) {}

template <class kind, int none> void store(kind item, unsigned count);
template <class T, int N> void store(T item, unsigned count) {}
} // namespace num

void numbers() { num::put(1, 2); }
void text(const Text &value) { num::put<16>(value, 2u); }
void item() { num::store<Text, 1>(Text{}, 2u); }
