#include "base_lib.h"

// Compiler-negative: g++ rejects the call, "'diamond_lib::DiamondBase' is an
// ambiguous base of 'app::SplitDerived'", so no CALLS edge may be recorded.
namespace app {
  struct SplitDerived : diamond_lib::SplitLeft, diamond_lib::SplitRight {};

  void run_ambiguous_diamond() {
    SplitDerived d;
    ping(d);
  }
}
