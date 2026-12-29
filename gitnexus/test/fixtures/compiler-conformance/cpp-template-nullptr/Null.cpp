// [lex.nullptr] nullptr is a value, distinct from the integer zero.
template<auto V> struct Base { void read() {} };
template<> struct Base<nullptr> { void read() {} };
template<> struct Base<0> { void read() {} };
struct Null : Base<nullptr> {};
struct Zero : Base<0> {};
void qualified(Null& d) { d.Base<nullptr>::read(); }
void zero(Zero& d) { d.Base<0>::read(); }
void direct(Base<nullptr>& d) { d.read(); }
void integer(Base<0>& d) { d.read(); }

template<auto V> struct Plain { void read() {} };
struct Simple : Plain<nullptr> {};
void simple(Simple& d) { d.Plain<nullptr>::read(); }
template<int* P> struct Address { void read() {} };
struct Pointer : Address<nullptr> {};
void pointer(Pointer& d) { d.Address<nullptr>::read(); }
struct Object { int field; };
template<int Object::* P> struct Member { void read() {} };
struct Field : Member<nullptr> {};
void member(Field& d) { d.Member<nullptr>::read(); }
template<decltype(nullptr) V> struct NullType { void read() {} };
struct Typed : NullType<nullptr> {};
void typed(Typed& d) { d.NullType<nullptr>::read(); }

template<auto V = nullptr> struct Default { void read() {} };
struct Omitted : Default<> {};
void omitted(Omitted& d) { d.Default<nullptr>::read(); }
struct Spelled : Default<nullptr> {};
void spelled(Spelled& d) { d.Default<>::read(); }
template<auto N> using Select = Base<N>;
void viaAlias(Null& d) { d.Select<nullptr>::read(); }
void receiver(Select<nullptr>& d) { d.read(); }
template<auto V> struct Forward : Base<V> {};
void through(Forward<nullptr>& d) { d.Base<nullptr>::read(); }
struct Import : Base<nullptr>, Base<0> { using Base<nullptr>::read; };
void imported(Import& d) { d.read(); }
