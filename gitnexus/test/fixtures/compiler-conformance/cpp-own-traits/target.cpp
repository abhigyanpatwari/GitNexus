#include <type_traits>

struct Color {};
namespace paint {
enum Color { red };
} // namespace paint

// The alias names the enum, although a class Color is visible at the calls.
namespace app {
using paint::Color;
using Shade = Color;
} // namespace app

template <class T> std::enable_if_t<std::is_enum_v<T>> mix(T value);
template <class T> std::enable_if_t<!std::is_enum_v<T>> mix(T value);

void enumAlias(app::Shade shade) { mix(shade); }
void enumArgument() { mix<app::Shade>(paint::red); }
void globalClass(Color color) { mix(color); }
