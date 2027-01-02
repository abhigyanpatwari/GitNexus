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
