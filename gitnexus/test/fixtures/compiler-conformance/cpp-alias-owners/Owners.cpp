struct Default { static constexpr int id() { return 1; } };
struct Local { static constexpr int id() { return 2; } };
using Choice = Default;

namespace api::detail {
using Choice = Local;
typedef Local Choice;
}
namespace service = api::detail;

struct Parent { using Choice = Local; };
struct Child : Parent {
    static constexpr int inherited() { return Choice::id(); }
};
struct Later {
    static constexpr int body() { return Choice::id(); }
    using Choice = Local;
};

struct Future;
using Forward = Future;
struct Future { static constexpr int id() { return 3; } };
using Enclosing = Parent;
using Projected = Enclosing::Choice;
using ViaNamespace = service::Choice;
template<class> using Fixed = Local;

constexpr int first() { return api::detail::Choice::id(); }
constexpr int second() { return service::Choice::id(); }
constexpr int third() { return ViaNamespace::id(); }
constexpr int inheritedQualified() { return Child::Choice::id(); }
constexpr int projected() { return Projected::id(); }
constexpr int fixed() { return Fixed<int>::id(); }
constexpr int complete() { return Forward::id(); }

static_assert(Child::inherited() == 2);
static_assert(Later::body() == 2);
static_assert(first() == 2);
static_assert(second() == 2);
static_assert(third() == 2);
static_assert(inheritedQualified() == 2);
static_assert(projected() == 2);
static_assert(fixed() == 2);
static_assert(complete() == 3);
