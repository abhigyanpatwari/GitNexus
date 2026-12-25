struct First { static constexpr int id() { return 1; } };
struct Second { static constexpr int id() { return 2; } };
using Pick = First;
namespace api { using Pick = First; }
namespace lib { using Pick = Second; }

namespace lib::nested { using Selected = Pick; }
namespace lib::nested::more { using Local = Selected; }
namespace client {
namespace api = lib;
using Selected = api :: Pick;
}
namespace own {
using namespace api;
using Pick = Second;
}
namespace versioned {
inline namespace v1 { namespace detail { using Pick = Second; } }
}
namespace same {
// The alias is introduced after its defining type-id, so the right side names ::Pick.
using Pick = Pick;
typedef Pick Also;
}
namespace global = lib;
template<class> using Fixed = lib::Pick;
// The alias begins at the exact end of the preceding namespace range.
namespace marker {}using Adjacent = lib :: Pick;

struct Base { using Pick = First; };
struct Derived : Base { using Pick = Second; };
struct Leaf : Derived {};
struct Left : virtual Base { using Pick = Second; };
struct Right : virtual Base {};
struct Diamond : Left, Right {};
struct Other { using Pick = Second; };
struct Selected : Base, Other { using Other::Pick; };

constexpr int nested() { return lib::nested::more::Local::id(); }
constexpr int relative() { return client::Selected::id(); }
constexpr int qualified() { return client::api :: Pick :: id(); }
constexpr int absolute() { return ::global::Pick::id(); }
constexpr int local() { return own::Pick::id(); }
constexpr int exposed() { return versioned::detail::Pick::id(); }
constexpr int outer() { return same::Also::id(); }
constexpr int fixed() { return Fixed<int>::id(); }
constexpr int nearest() { return Leaf::Pick::id(); }
constexpr int introduced() { return Selected::Pick::id(); }
constexpr int dominant() { return Diamond::Pick::id(); }
constexpr int adjacent() { return Adjacent::id(); }

static_assert(nested() == 2);
static_assert(relative() == 2);
static_assert(qualified() == 2);
static_assert(absolute() == 2);
static_assert(local() == 2);
static_assert(exposed() == 2);
static_assert(outer() == 1);
static_assert(fixed() == 2);
static_assert(nearest() == 2);
static_assert(introduced() == 2);
static_assert(dominant() == 2);
static_assert(adjacent() == 2);
