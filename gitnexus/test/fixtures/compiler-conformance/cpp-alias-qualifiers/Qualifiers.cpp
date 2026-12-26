struct Value {
    constexpr int read() { return 1; }
    constexpr int read() const { return 2; }
    int read() volatile { return 3; }
    int read() const volatile { return 4; }
};

using Bare = Value;
using Frozen = const Bare;
using Chain = Frozen;
using Trailing = Bare const;
typedef const Value Locked;
using Changing = volatile Bare;

constexpr int frozen() { Frozen v{}; return v.read(); }
constexpr int plain() { Bare v{}; return v.read(); }
constexpr int throughChain(Chain& v) { return v.read(); }
constexpr int trailing() { Trailing v{}; return v.read(); }
constexpr int fromTypedef() { Locked v{}; return v.read(); }
int changing(Changing& v) { return v.read(); }
int combined(const Changing& v) { return v.read(); }

struct Derived : Value {
    constexpr int inherited() const { return Bare::read(); }
};

static_assert(frozen() == 2);
static_assert(plain() == 1);
static_assert(throughChain(Value{}) == 2);
static_assert(trailing() == 2);
static_assert(fromTypedef() == 2);
static_assert(Derived{}.inherited() == 2);

constexpr int localMutable() {
    Value source{};
    Bare& local = source;
    return local.read();
}
constexpr int localConst() {
    Value source{};
    const Bare& local{source};
    return local.read();
}
constexpr int localTypedef() {
    Value source{};
    Locked& local = source;
    return local.read();
}
constexpr int localRvalue() {
    Bare&& local = Value{};
    return local.read();
}
static_assert(localMutable() == 1 && localConst() == 2);
static_assert(localTypedef() == 2 && localRvalue() == 1);
