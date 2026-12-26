constexpr int address(int*) { return 1; }
constexpr int address(...) { return 2; }
constexpr int braced() { return address(int{}); }
