// An unnamed parameter takes an argument, but introduces no binding.
namespace ns { using Int = int; }
struct Widget { constexpr int read() const { return 1; } };
struct Other { constexpr int read() const { return 2; } };

template<ns::Int, class T> using Alias = T;
template<ns::Int, class T, ns::Int, class U> using Fourth = U;
template<class T, ns::Int> using Front = T;
constexpr int first(Alias<1, Widget> v) { return v.read(); }
constexpr int fourth(Fourth<1, Widget, 2, Other> v) { return v.read(); }
constexpr int last(Front<Widget, 1> v) { return v.read(); }
static_assert(first({}) == 1 && fourth({}) == 2 && last({}) == 1);

// A default can belong to the unnamed slot or refer to an earlier name.
template<ns::Int = 1, class T = Widget> using Defaulted = T;
template<ns::Int, class T, class U = T> using Forward = U;
template<class T, void (*)(int n) = nullptr> using Optional = T;
constexpr int defaulted(Defaulted<> v) { return v.read(); }
constexpr int forwarded(Forward<1, Other> v) { return v.read(); }
constexpr int optional(Optional<Other> v) { return v.read(); }
static_assert(defaulted({}) == 1 && forwarded({}) == 2 && optional({}) == 2);

// A function declarator occupies one slot. Nested aliases keep their own positions.
template<void (*F)(int n), class T> using Function = T;
using Selected = Alias<0, Widget>;
template<class T> using Wrapped = Alias<1, T>;
constexpr int callback(Function<nullptr, Other> v) { return v.read(); }
constexpr int nested(Selected v) { return v.read(); }
constexpr int wrapped(Wrapped<Other> v) { return v.read(); }
static_assert(callback({}) == 2 && nested({}) == 1 && wrapped({}) == 2);
