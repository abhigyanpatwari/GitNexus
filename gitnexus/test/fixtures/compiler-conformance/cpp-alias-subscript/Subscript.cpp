struct Value;
using Frozen = const Value;
struct Deferred { constexpr Frozen operator[](int) const; };

struct Value {
    constexpr int read() && { return 1; }
    constexpr int read() const && { return 2; }
    constexpr int read() const & { return 3; }
};

constexpr Frozen Deferred::operator[](int) const { return {}; }
using Chain = Frozen;
using Plain = Value;
template<int> using Fixed = Frozen;

struct Box {
    constexpr Frozen operator[](int) const { return {}; }
    constexpr Plain operator[](long) const { return {}; }
};

template<class T> struct Table {
    constexpr T operator[](int) const { return {}; }
    constexpr Frozen operator[](long) const { return {}; }
};

constexpr int frozen(Box box) { return box[0].read(); }
constexpr int plain(Box box) { return box[0L].read(); }
constexpr int generic(Table<Chain> box) { return box[0].read(); }
constexpr int ordinary(Table<Value> box) { return box[0].read(); }
constexpr int explicitCv(Table<const Plain> box) { return box[0].read(); }
constexpr int declaredCv(Table<const Value> box) { return box[0].read(); }
constexpr int deferred(Deferred box) { return box[0].read(); }
constexpr int valueArgument(Table<Fixed<3>> box) { return box[0].read(); }

namespace api { using Alias = Frozen; }
constexpr int qualified(Table<api::Alias> box) { return box[0].read(); }

static_assert(frozen({}) == 2);
static_assert(plain({}) == 1);
static_assert(generic({}) == 2);
static_assert(ordinary({}) == 1);
static_assert(explicitCv({}) == 2);
static_assert(declaredCv({}) == 2);
static_assert(deferred({}) == 2);
static_assert(valueArgument({}) == 2);
static_assert(qualified({}) == 2);

namespace client {
using Frozen = Value;
constexpr int local(Box box) { return box[0].read(); }
constexpr int arg(Table<Frozen> box) { return box[0].read(); }
constexpr int fixed(Table<Frozen> box) { return box[0L].read(); }
}
static_assert(client::local({}) == 2);
static_assert(client::arg({}) == 1);
static_assert(client::fixed({}) == 2);

namespace store {
struct Value { constexpr int read() const && { return 4; } };
using Alias = const Value;
struct Box { constexpr Alias operator[](int) const { return {}; } };
constexpr int outer(::Box box) { return box[0].read(); }
}
constexpr int inner(store::Box box) { return box[0].read(); }
constexpr int argument(Table<store::Alias> box) { return box[0].read(); }
static_assert(store::outer({}) == 2);
static_assert(inner({}) == 4);
static_assert(argument({}) == 4);

struct Local {
    using Plain = const Value;
    constexpr Plain operator[](int) const { return {}; }
};
template<class T> struct Member {
    typedef Value Frozen;
    constexpr Frozen operator[](int) const { return {}; }
};
constexpr int localAlias(Local box) { return box[0].read(); }
constexpr int memberAlias(Member<int> box) { return box[0].read(); }
static_assert(localAlias({}) == 2);
static_assert(memberAlias({}) == 1);
