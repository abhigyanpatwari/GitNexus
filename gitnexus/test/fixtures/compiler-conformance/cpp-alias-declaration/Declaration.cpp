struct Impl { static constexpr int id() { return 1; } };
struct Other { static constexpr int id() { return 2; } };
using Link = Impl;
using Choice = Impl;

namespace api {
using Early = Impl;
typedef Impl EarlyTypedef;
using Chain = Link;
using Link = Other;
struct Impl { static constexpr int id() { return 3; } };
using Absolute = ::Impl;
typedef ::Link AbsoluteLink;
using Choice = Other;
}

namespace api {
constexpr int early() { return Early::id(); }
constexpr int earlyTypedef() { return EarlyTypedef::id(); }
constexpr int chain() { return Chain::id(); }
constexpr int absolute() { return Absolute::id(); }
constexpr int absoluteLink() { return AbsoluteLink::id(); }
constexpr int reopened() { return Choice::id(); }
}

namespace user {
namespace api { struct Impl { static constexpr int id() { return 4; } }; }
using Local = api::Impl;
constexpr int relative() { return Local::id(); }

struct Owner {
    using Choice = Other;
    static constexpr int inside() { return Choice::id(); }
};
constexpr int nested() { return Owner::Choice::id(); }
}

static_assert(api::early() == 1);
static_assert(api::earlyTypedef() == 1);
static_assert(api::chain() == 1);
static_assert(api::absolute() == 1);
static_assert(api::absoluteLink() == 1);
static_assert(api::reopened() == 2);
static_assert(user::relative() == 4);
static_assert(user::Owner::inside() == 2);
static_assert(user::nested() == 2);
