int sum(int value) { return value > 0 ? value + sum(value - 1) : 0; }
int start(void) { return sum(4); }
