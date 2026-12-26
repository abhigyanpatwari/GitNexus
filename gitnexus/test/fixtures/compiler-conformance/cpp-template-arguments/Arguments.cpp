template<int N> struct Size { constexpr int read() const { return N; } };
struct Four : Size<4> {};
constexpr int hex(const Four& f) { return f.Size<0x4>::read(); }
constexpr int octal(const Four& f) { return f.Size<04>::read(); }
constexpr int binary(const Four& f) { return f.Size<0b1'00>::read(); }
constexpr int suffix(const Four& f) { return f.Size<4u>::read(); }
static_assert(hex({}) == 4 && octal({}) == 4 && binary({}) == 4 && suffix({}) == 4);

template<auto N> struct Tag { constexpr int read() const { return N; } };
struct Number : Tag<4> {};
constexpr int deduced(const Number& n) { return n.Tag<0x4>::read(); }
static_assert(deduced({}) == 4);

template<class T> struct Base { constexpr int read() const { return 1; } };
template<class T> struct L : Base<T&> {};
template<class T> struct R : Base<T&&> {};
constexpr int ll(const L<int&>& x) { return x.Base<int&>::read(); }
constexpr int lr(const L<int&&>& x) { return x.Base<int&>::read(); }
constexpr int rl(const R<int&>& x) { return x.Base<int&>::read(); }
constexpr int rr(const R<int&&>& x) { return x.Base<int&&>::read(); }
static_assert(ll({}) == 1 && lr({}) == 1 && rl({}) == 1 && rr({}) == 1);

template<class T, class F = int> struct Box {};
struct Item : Base<Box<char>> {};
constexpr int nested(const Item& i) { return i.Base<Box<char, int>>::read(); }
template<class T, class U = T> struct Together {};
template<class T> struct Group : Base<Together<T, T>> {};
constexpr int together(const Group<short>& g) { return g.Base<Together<short>>::read(); }
static_assert(nested({}) == 1 && together({}) == 1);

struct Impl { static constexpr int read() { return 7; } };
struct Reader { constexpr int allowed() const; int allowed(int) const; };
class Host {
    friend constexpr int Reader::allowed() const;
    using Key = Impl;
};
constexpr int Reader::allowed() const { return Host::Key::read(); }
template<class> using Fixed = Impl;
template<int> using Value = Impl;
constexpr int onType() { return Fixed<int>::read(); }
constexpr int onValue() { return Value<42>::read(); }
static_assert(Reader{}.allowed() == 7 && onType() == 7 && onValue() == 7);
