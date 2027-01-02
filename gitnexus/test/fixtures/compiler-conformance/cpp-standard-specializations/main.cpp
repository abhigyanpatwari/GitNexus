#include <iosfwd>
#include <limits>

struct Half {
  short bits;
};
struct Letter;

namespace std {
template <> struct numeric_limits<Half> {
  static Half max();
  static Half lowest();
};
template <> struct char_traits<Letter> {
  static int compare(const Letter *left, const Letter *right, size_t count);
  static size_t length(const Letter *text);
};
} // namespace std

void largest() { std::numeric_limits<Half>::max(); }
void smallest() { std::numeric_limits<Half>::lowest(); }
void measure(const Letter *text) { std::char_traits<Letter>::length(text); }
void order(const Letter *text) { std::char_traits<Letter>::compare(text, text, 1); }
