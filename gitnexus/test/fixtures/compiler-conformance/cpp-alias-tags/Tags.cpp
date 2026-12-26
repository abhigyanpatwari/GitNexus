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

typedef union Packet {
    int data;
    static constexpr int id() { return 9; }
    constexpr int read() const { return data; }
} Payload;
using Message = Payload;
typedef union Packet Repeated;
typedef union PendingUnion Token;
union PendingUnion { static constexpr int id() { return 10; } };
union Request;
using Command = Request;
union Request { static constexpr int id() { return 11; } };

namespace wire {
typedef union Packet { static constexpr int id() { return 12; } } Payload;
}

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
constexpr int unionAlias() { return Payload::id(); }
constexpr int unionObject(Payload p) { return p.read(); }
constexpr int unionChain() { return Message::id(); }
constexpr int unionTag() { return Packet::id(); }
constexpr int unionRepeated() { return Repeated::id(); }
constexpr int unionIntroduced() { return Token::id(); }
constexpr int unionForward() { return Command::id(); }
constexpr int unionNested() { return wire::Payload::id(); }

static_assert(same() == 1);
static_assert(direct() == 1);
static_assert(frozen() == 3);
static_assert(tagged() == 4);
static_assert(record() == 5);
static_assert(throughForward() == 6);
static_assert(elaborated() == 7);
static_assert(lexical() == 1);
static_assert(unionAlias() == 9);
static_assert(unionObject({42}) == 42);
static_assert(unionChain() == 9);
static_assert(unionTag() == 9);
static_assert(unionRepeated() == 9);
static_assert(unionIntroduced() == 10);
static_assert(unionForward() == 11);
static_assert(unionNested() == 12);

// A typedef can give an unnamed union its concrete name.
typedef union { Packet item; int code; } *Address, Storage, Store;
constexpr int throughUnion(const Storage& value) { return value.item.read(); }
constexpr int throughStore(const Store& value) { return value.item.read(); }
constexpr int throughAddress(Address value) { return value->item.read(); }
constexpr int pointerField() { Storage s{{42}}; return throughAddress(&s); }
static_assert(throughUnion({{42}}) == 42);
static_assert(throughStore({{42}}) == 42);
static_assert(pointerField() == 42);

struct Box { Value item; mutable Value other; };
using View = const Box;
constexpr int throughConstField(View& value) { return value.item.read(); }
constexpr int throughMutableField(View& value) { return value.other.read(); }
static_assert(throughConstField({}) == 3);
static_assert(throughMutableField({}) == 2);

typedef struct { Value item; } NamedFirst, Secondary;
constexpr int throughSecondary(const Secondary& s) { return s.item.read(); }
static_assert(throughSecondary({}) == 3);

typedef Value *&PointerRef, *const& FixedPointerRef;
typedef const Value *&FrozenPointerRef;
constexpr int throughPointerRef(PointerRef p) { return p->read(); }
constexpr int throughFixedPointer(FixedPointerRef p) { return p->read(); }
constexpr int throughFrozenPointer(FrozenPointerRef p) { return p->read(); }
static_assert([] {
    Value item{};
    Value* p = &item;
    const Value* q = p;
    return throughPointerRef(p) == 2 && throughFixedPointer(p) == 2 && throughFrozenPointer(q) == 3;
}());

namespace templates {
template<class T> union Payload { T value; };
template<class T> union Payload<T*> { T* pointer; };
using Stored = Payload<int>;
using Address = Payload<int*>;
static_assert(Stored{42}.value == 42);
static_assert(Address{nullptr}.pointer == nullptr);
}

namespace enums {
template<class, class> constexpr bool sameType = false;
template<class T> constexpr bool sameType<T, T> = true;
typedef enum Color { Red } *ColorPtr, Shade, &ColorRef;
typedef enum { Blue } *Ptr, Hue, Alias, &Ref;
static_assert(sameType<ColorPtr, Color*> && sameType<Shade, Color> && sameType<ColorRef, Color&>);
static_assert(sameType<Ptr, Hue*> && sameType<Alias, Hue> && sameType<Ref, Hue&>);
}

typedef const struct { Value item; } FrozenBox, FrozenCopy;
using ReadOnly = FrozenBox;
constexpr int throughBox(FrozenBox& box) { return box.item.read(); }
constexpr int throughCopy(FrozenCopy& box) { return box.item.read(); }
constexpr int throughReadOnly(ReadOnly& box) { return box.item.read(); }
static_assert(throughBox({}) == 3 && throughCopy({}) == 3 && throughReadOnly({}) == 3);

typedef volatile union {
    int code;
    int read() { return 1; }
    int read() volatile { return 2; }
} Signal;
int throughSignal() { Signal signal{}; return signal.read(); }

typedef const struct {
    constexpr int read() { return 30; }
    constexpr int read() const { return 31; }
} FrozenValue, FrozenAgain, *FrozenPtr;
using ByValue = FrozenValue;
constexpr int fromFrozen(FrozenValue& value) { return value.read(); }
constexpr int fromSecond(FrozenAgain& value) { return value.read(); }
constexpr int fromPtr(FrozenPtr value) { return value->read(); }
constexpr int fromChain(ByValue& value) { return value.read(); }
static_assert([] {
    FrozenValue value{};
    return fromFrozen(value) == 31 && fromSecond(value) == 31 &&
           fromPtr(&value) == 31 && fromChain(value) == 31;
}());

typedef const class {
public:
    constexpr int read() { return 40; }
    constexpr int read() const { return 41; }
} FrozenClass, FrozenClassCopy;
constexpr int fromClass(FrozenClassCopy& value) { return value.read(); }
static_assert(fromClass({}) == 41);

struct Container {
    FrozenValue member;
    FrozenPtr pointer;
};
constexpr int fromConstMember(Container& box) { return box.member.read(); }
constexpr int fromPointerMember(Container& box) { return box.pointer->read(); }
static_assert([] {
    FrozenValue value{};
    Container box{{}, &value};
    return fromConstMember(box) == 31 && fromPointerMember(box) == 31;
}());
