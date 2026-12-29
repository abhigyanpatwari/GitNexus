#include "Grant.hpp"

// The same inline definition appears in a second translation unit.
struct Client {
  static int enter(Vault v) { return v.read(); }
};

#define FLAG(x) 1
class Gate {
#if FLAG
  friend class Inactive;
#else
  friend class Bare;
#endif
#ifdef FLAG
  friend class Defined;
#endif
  constexpr int read() const { return 1; }
};
struct Bare { static constexpr int test(Gate g) { return g.read(); } };
struct Defined { static constexpr int test(Gate g) { return g.read(); } };
static_assert(Bare::test({}) == 1 && Defined::test({}) == 1);

#undef FLAG // no longer defined
class Next {
#ifdef FLAG
  friend class Stale;
#else
  friend class Current;
#endif
  constexpr int read() const { return 2; }
};
struct Current { static constexpr int test(Next n) { return n.read(); } };
static_assert(Current::test({}) == 2);
