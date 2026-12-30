#include "Forward.hpp"

struct Future { static constexpr int id() { return 1; } };
namespace api {
struct Future { static constexpr int id() { return 2; } };
}
struct Owner {
    static constexpr int body() { return Selected::id(); }
    struct Item { static constexpr int id() { return 3; } };
    using Selected = Item;
};
typedef struct Future Global;
constexpr int fromHeader() { return FromHeader::id(); }
constexpr int fromNamespace() { return api::Selected::id(); }
constexpr int fromTag() { return Global::id(); }

static_assert(fromHeader() == 1);
static_assert(fromNamespace() == 2);
static_assert(Owner::body() == 3);
static_assert(fromTag() == 1);

struct Pending;
using Handle = Pending;
extern Handle* pointer;
extern Handle& reference;
struct Pending { int read(); };
int byPointer() { return pointer->read(); }
int byReference() { return reference.read(); }

constexpr int local() {
    struct Future;
    using Selected = Future;
    struct Future { static constexpr int id() { return 4; } };
    return Selected::id();
}
struct Outer {
    struct Future;
    using Selected = Future;
    struct Future { static constexpr int id() { return 5; } };
};
constexpr int nested() { return Outer::Selected::id(); }
static_assert(local() == 4);
static_assert(nested() == 5);
