namespace {
struct T { static constexpr int run() { return 1; } };
using Hidden = T;
}
struct T { static constexpr int run() { return 2; } };
using Chosen = ::T;
namespace { using Local = T; }
namespace api {
namespace {
struct S { static constexpr int run() { return 3; } };
using Member = S;
}
struct S { static constexpr int run() { return 4; } };
}
using Inside = api::S;
using Original = ::Hidden;

constexpr int outer() { return Chosen::run(); }
constexpr int inner() { return Local::run(); }
constexpr int narrow() { return Inside::run(); }
constexpr int exposed() { return api::Member::run(); }
constexpr int implicit() { return Original::run(); }

static_assert(outer() == 2 && inner() == 1 && narrow() == 4 && exposed() == 3 && implicit() == 1);

namespace Lib::Detail::Core {
struct Record { static constexpr int run() { return 5; } };
}
namespace Library = Lib;
namespace Detail = Lib::Detail;
using ViaOuter = Library::Detail::Core::Record;
using ViaInner = Detail::Core::Record;
constexpr int fromOuter() { return ViaOuter::run(); }
constexpr int fromInner() { return ViaInner::run(); }
static_assert(fromOuter() == 5 && fromInner() == 5);

namespace External {
struct Value { static constexpr int run() { return 6; } };
}
namespace {
struct Value { static constexpr int run() { return 7; } };
namespace Client {
using namespace ::External;
using Selected = Value;
constexpr int localValue() { return Selected::run(); }
}
}
static_assert(Client::localValue() == 7);

namespace Parent {
namespace Outside { struct Key { static constexpr int run() { return 8; } }; }
namespace {
struct Key { static constexpr int run() { return 9; } };
namespace Client {
using namespace Outside;
using Selected = Key;
constexpr int localKey() { return Selected::run(); }
}
}
static_assert(Client::localKey() == 9);
}

namespace Lookup {
using namespace Lib::Detail;
using Nested = Core::Record;
constexpr int byDirective() { return Nested::run(); }
static_assert(byDirective() == 5);
}
