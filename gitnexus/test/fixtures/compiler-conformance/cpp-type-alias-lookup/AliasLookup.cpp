namespace api {
struct Left {
    static constexpr int run() { return 1; }
    constexpr int read() const { return 1; }
};
typedef Left First;
using Alias = First;
}

namespace user {
namespace api {
struct Alias {
    static constexpr int run() { return 2; }
    constexpr int read() const { return 2; }
};
}

constexpr int relativeStatic() { return api::Alias::run(); }
constexpr int absoluteStatic() { return ::api::Alias::run(); }

constexpr int relativeInstance() {
    api::Alias value;
    return value.read();
}

constexpr int absoluteInstance() {
    ::api::Alias value;
    return value.read();
}
}

static_assert(user::relativeStatic() == 2);
static_assert(user::absoluteStatic() == 1);
static_assert(user::relativeInstance() == 2);
static_assert(user::absoluteInstance() == 1);
