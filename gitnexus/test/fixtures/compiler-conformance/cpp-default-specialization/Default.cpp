// No aliases or qualified calls can trigger class lookup for this file.
template<unsigned N = 1, auto M = N> struct Range { int read(); };
template<> struct Range<1, 1u> { int read(); };
int specialized(Range<1>& v) { return v.read(); }
int allDefault(Range<>& v) { return v.read(); }
int primary(Range<1, 1>& v) { return v.read(); }
int explicitType(Range<1, 1u>& v) { return v.read(); }
