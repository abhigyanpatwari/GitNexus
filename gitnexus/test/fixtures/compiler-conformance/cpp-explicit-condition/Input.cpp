struct Allowed { explicit(false) operator int() const { return 3; } };
struct Explicit { explicit(true) operator int() const { return 1; } };
struct Zero { explicit(0) operator int() const { return 2; } };
struct Sum { explicit(40000 + 0 == 40000) operator int() const { return 4; } };
struct LargerSum { explicit(40000 + 30000 != 70000) operator int() const { return 5; } };
int selectNumber(int) { return 1; }
int selectNumber(...) { return 2; }
int implicitConversion() { return selectNumber(Allowed{}); }
int explicitConversion() { return selectNumber(Explicit{}); }
int zeroConversion() { return selectNumber(Zero{}); }
int equalSum() { return selectNumber(Sum{}); }
int unequalSum() { return selectNumber(LargerSum{}); }
