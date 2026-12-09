#pragma once

namespace base_lib {
  struct Base {};
  void log(Base);

  struct Root {};
  void trace(Root);
}

namespace middle_lib {
  struct Mid : base_lib::Root {};
}

namespace diamond_lib {
  struct DiamondBase {};
  struct LeftBranch : virtual DiamondBase {};
  struct RightBranch : virtual DiamondBase {};
  void ping(DiamondBase);

  // Without virtual inheritance the shared base is ambiguous (see ambiguous.cpp).
  struct SplitLeft : DiamondBase {};
  struct SplitRight : DiamondBase {};
}
