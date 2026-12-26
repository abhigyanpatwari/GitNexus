struct Item { int read() { return 1; } };
struct Entry { int read() { return 2; } };
struct Index {
    Item operator[](const int i) { return {}; }
    Entry operator[](long i) { return {}; }
};
int first(Index values) { return values[0].read(); }
int second(Index values) { return values[1L].read(); }
int wideZero(Index values) { return values[0L].read(); }
int variable(Index values, long key) { return values[key].read(); }
struct ReadOnly {
    Item operator[](int const i) const { return {}; }
};
int readOnly(const ReadOnly& values) { return values[0].read(); }
struct Qualified {
    Item operator[](int i) { return {}; }
    Entry operator[](int i) const { return {}; }
};
int mutableValue(Qualified& values) { return values[0].read(); }
int constValue(Qualified const& values) { return values[0].read(); }
int pointer(Entry* values) { return values[1].read(); }
namespace ns {
struct Access {
    Item operator[](int) { return {}; }
    Entry operator[](int) const { return {}; }
};
}
namespace other {
struct Access { Item operator[](int) const { return {}; } };
}
namespace alias = ns;
int qualified(ns::Access& values) { return values[0].read(); }
int qualifiedConst(const ns::Access& values) { return values[0].read(); }
int qualifiedLocal() { const ns::Access values; return values[0].read(); }
int otherConst(const other::Access& values) { return values[0].read(); }
int aliased(const alias::Access& values) { return values[0].read(); }
