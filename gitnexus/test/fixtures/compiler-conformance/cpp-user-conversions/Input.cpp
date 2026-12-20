struct Small { operator short() const { return 1; } };
struct Single { operator float() const { return 2; } };
int promote(int) { return 1; }
int promote(double) { return 2; }
int widen(int) { return 3; }
int widen(double) { return 4; }
int truth(bool) { return 5; }
int truth(int) { return 6; }
int integral() { return promote(Small{}); }
int floating() { return widen(Single{}); }
int preferNumeric() { return truth(Small{}); }
