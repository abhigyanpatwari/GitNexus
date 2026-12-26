struct Left {
    static constexpr int run() { return 1; }
    constexpr int read() & { return 2; }
    constexpr int read() const & { return 3; }
    constexpr int read() && { return 4; }
};
struct Other {
    static int run();
    int read();
};

using Plain = Left;
using Pointer = Left*;
template<class> using FixedPtr = Left*;
template<class> using FixedValue = Left;
using Reference = Left&;
using Frozen = const Left;
using FrozenPtr = Frozen*;
using FrozenRef = Frozen&;
using RRef = Left&&;
using RefPointer = Pointer&;
using TopConst = Left* const;
typedef Left* TypedefPtr;
typedef const Left& TypedefRef;
typedef Left&& TypedefRRef;
typedef Left *const Stable, *Mutable;
typedef const Left *Pointee, Locked, &LockedRef, *const Both;

constexpr int pointerAlias(Pointer v) { return v->run(); }
constexpr int outerPointer(Plain* v) { return v->read(); }
constexpr int constPointee(const Plain* v) { return v->read(); }
constexpr int pointerReference(Pointer& v) { return v->read(); }
constexpr int argumentPointer(FixedPtr<Other*> v) { return v->read(); }
constexpr int outsideArgument(FixedValue<Other*>* v) { return v->read(); }
constexpr int referenceAlias(Reference v) { return v.run(); }
constexpr int mutablePointer(Pointer v) { return v->read(); }
constexpr int mutableReference(Reference v) { return v.read(); }
constexpr int frozenPointer(FrozenPtr v) { return v->read(); }
constexpr int frozenReference(FrozenRef v) { return v.read(); }
constexpr int rvalueReference(RRef v) { return v.read(); }
constexpr int cvPointer(const Pointer v) { return v->read(); }
constexpr int topConst(TopConst v) { return v->read(); }
constexpr int byPtrReference(RefPointer v) { return v->read(); }
constexpr int tdPointer(TypedefPtr v) { return v->read(); }
constexpr int tdReference(TypedefRef v) { return v.read(); }
constexpr int tdRvalue(TypedefRRef v) { return v.read(); }
constexpr int tdStable(Stable v) { return v->read(); }
constexpr int tdMutable(Mutable v) { return v->read(); }
constexpr int tdPointee(Pointee v) { return v->read(); }
constexpr int tdLocked(Locked& v) { return v.read(); }
constexpr int tdLockedRef(LockedRef v) { return v.read(); }
constexpr int tdBoth(Both v) { return v->read(); }

int allocated() {
    auto p = new Plain();
    int result = p->read();
    delete p;
    return result;
}

constexpr Plain* address(Plain& value) { return &value; }
constexpr int viaReturn(Plain& value) {
    auto p = address(value);
    return p->read();
}

constexpr bool check() {
    Left l;
    Pointer p = &l;
    return pointerAlias(p) == 1 && referenceAlias(l) == 1 &&
           outerPointer(p) == 2 && constPointee(p) == 3 &&
           pointerReference(p) == 2 && argumentPointer(p) == 2 &&
           outsideArgument(p) == 2 && viaReturn(l) == 2 &&
           mutablePointer(p) == 2 && mutableReference(l) == 2 &&
           frozenPointer(p) == 3 && frozenReference(l) == 3 &&
           rvalueReference(Left{}) == 2 && cvPointer(p) == 2 &&
           topConst(p) == 2 && byPtrReference(p) == 2 &&
           tdPointer(p) == 2 && tdReference(l) == 3 && tdRvalue(Left{}) == 2 &&
           tdStable(p) == 2 && tdMutable(p) == 2 && tdPointee(p) == 3 &&
           tdLocked(l) == 3 && tdLockedRef(l) == 3 && tdBoth(p) == 3;
}

static_assert(check());

// A pointer declarator applies only to its own function.
Plain *firstPointer(), lastValue();
Plain firstValue(), *lastPointer();
int afterPointer() {
    auto value = lastValue();
    return value.read();
}
int afterValue() {
    auto pointer = lastPointer();
    return pointer->read();
}
