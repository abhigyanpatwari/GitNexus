struct Number {
  operator int() const;
};
struct Text {
  operator const char *() const;
};

struct Plain : Number {};
template <class T> struct Wrapped : Number {};
template <class T> struct Nested : Wrapped<T> {};
struct Both : Number, Text {};
struct Left : virtual Number {};
struct Right : virtual Number {};
struct Diamond : Left, Right {};
struct Redeclared : Both {
  operator int() const;
};
struct Writable {
  operator int();
};
struct Stored : Writable {};

template <class T> struct Typed {
  operator T() const;
};
// Without a sign only operator long is left.
template <bool IsSigned> struct Range {
  operator int() const requires(IsSigned);
  operator long() const;
};

void only(int value);
void pick(int value);
void pick(const char *value);
void any(int value);
void any(...);
void narrow(short value);

namespace api {
void scan(int value);
void scan(...);
} // namespace api

struct Reader {
  void skip(int value);
  void plain(Plain value) { skip(value); }
  void wrapped(Wrapped<int> value) { skip(value); }
};

void plainOnly(Plain value) { only(value); }
void wrappedOnly(Wrapped<int> value) { only(value); }
void nestedOnly() { only(Nested<int>{}); }
void typedOnly(Typed<int> value) { only(value); }

void plainPick(Plain value) { pick(value); }
void wrappedPick(Wrapped<int> value) { pick(value); }
void nestedPick(Nested<int> value) { pick(value); }
void diamondPick(Diamond value) { pick(value); }

void wrappedAny(Wrapped<int> value) { any(value); }
void storedAny(Stored value) { any(value); }
void constantAny(const Stored value) { any(value); }
void bothAny(Both value) { any(value); }
void redeclaredAny(Redeclared value) { any(value); }

void wrappedScan(Wrapped<int> value) { api::scan(value); }
void nestedScan(Nested<char> value) { api::scan(value); }

void unsignedRange(Range<false> value) { narrow(value); }
void newUnsignedRange() { narrow(Range<false>{}); }
