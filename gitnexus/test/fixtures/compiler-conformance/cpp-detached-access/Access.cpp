// Access in an out-of-line body is independent of type aliases.
struct Base {
protected:
    constexpr int read() const { return 13; }
};
struct Derived : Base {
    constexpr int own(const Derived&) const;
    static constexpr int local() { return Derived::Details::read(); }
    struct Details { static constexpr int read() { return 17; } };
};
static_assert(Derived::local() == 17);
constexpr int Derived::own(const Derived& other) const { return other.read(); }
static_assert(Derived{}.own(Derived{}) == 13);

namespace api {
struct Handle : private Base {
    constexpr int through(const Handle&) const;
};
}
constexpr int api::Handle::through(const Handle& other) const { return other.read(); }
static_assert(api::Handle{}.through(api::Handle{}) == 13);
