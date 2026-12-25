struct Target {
    static constexpr int run() { return 1; }
    constexpr int read() const { return 2; }
};

namespace lib {
struct Target {
    static constexpr int run() { return 3; }
    constexpr int read() const { return 4; }
};
template<int> using Scoped = Target;
}

template<int N> using Fixed = Target;
template<class, bool Flag> using Mixed = lib::Target;
template<auto> using Deduced = Target;
template<int N = 4> using Defaulted = lib::Target;
template<int, class = void> using Partial = ::Target;

constexpr int direct() { return Fixed<1>::run(); }
constexpr int qualified() { return ::lib :: Scoped < 7 >::run(); }
constexpr int shift() { return Fixed<(1 << 2)>::run(); }
constexpr int ungrouped() { return Fixed<1 << 2>::run(); }
constexpr int compact(Deduced<1<<2> v) { return v.read(); }
constexpr int comparison() { return Fixed<(3 > 1)>::run(); }
constexpr int less() { return Fixed<1 < 2>::run(); }
constexpr int byReference(const Fixed<-1>& v) { return v.read(); }
constexpr int mixed() { return Mixed<int, true>::run(); }
constexpr int byValue(Mixed <char, false> v) { return v.read(); }
constexpr int unnamed() { return Deduced<7>::run(); }
constexpr int omitted() { return Defaulted<>::run(); }
constexpr int commented() { return Defaulted< /* default */ >::run(); }
constexpr int supplied() { return Defaulted<9>::run(); }
constexpr int partial() { return Partial<5>::run(); }

static_assert(direct() == 1);
static_assert(qualified() == 3);
static_assert(shift() == 1);
static_assert(ungrouped() == 1);
static_assert(compact({}) == 2);
static_assert(comparison() == 1);
static_assert(less() == 1);
static_assert(byReference({}) == 2);
static_assert(mixed() == 3);
static_assert(byValue({}) == 4);
static_assert(unnamed() == 1);
static_assert(omitted() == 3);
static_assert(commented() == 3);
static_assert(supplied() == 3);
static_assert(partial() == 1);
