struct Value {
    static constexpr int id() { return 1; }
    constexpr int read() { return 2; }
    constexpr int read() const { return 3; }
};
typedef struct Value Value;
using Same = Value;
using Frozen = const ::Value;
typedef struct Named { static constexpr int id() { return 4; } } Wrapped;
typedef struct Record { static constexpr int id() { return 5; } } Record;
typedef struct Pending Handle;
struct Pending { static constexpr int id() { return 6; } };
using Future = struct Late;
struct Late { static constexpr int id() { return 7; } };

namespace inner {
typedef struct Value Visible;
struct Value { static constexpr int id() { return 8; } };
}

constexpr int same() { return Same::id(); }
constexpr int direct() { return Value::id(); }
constexpr int frozen() { Frozen v{}; return v.read(); }
constexpr int tagged() { return Wrapped::id(); }
constexpr int record() { return Record::id(); }
constexpr int throughForward() { return Handle::id(); }
constexpr int elaborated() { return Future::id(); }
constexpr int lexical() { return inner::Visible::id(); }

static_assert(same() == 1);
static_assert(direct() == 1);
static_assert(frozen() == 3);
static_assert(tagged() == 4);
static_assert(record() == 5);
static_assert(throughForward() == 6);
static_assert(elaborated() == 7);
static_assert(lexical() == 1);
