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
