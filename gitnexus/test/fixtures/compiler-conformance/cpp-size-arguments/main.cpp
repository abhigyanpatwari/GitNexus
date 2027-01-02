template <auto N> struct Slot {
  void run();
};
template <> struct Slot<sizeof(int)> {
  void run();
};

void sameSize(Slot<sizeof(unsigned)> &slot) { slot.run(); }
void sameSpelling(Slot<sizeof(int)> &slot) { slot.run(); }
void otherSize(Slot<sizeof(char)> &slot) { slot.run(); }
void otherType(Slot<4> &slot) { slot.run(); }

// sizeof(long) has one value, so it cannot be 4 and 8 at once.
template <auto A, auto B> struct Pair {
  static void run();
};
template <> struct Pair<sizeof(long), sizeof(long)> {
  static void run();
};

void differentSizes() { Pair<sizeof(int), sizeof(double)>::run(); }
void sameSizes() { Pair<sizeof(long), sizeof(long)>::run(); }
void oneOtherSize() { Pair<sizeof(long), sizeof(char)>::run(); }
