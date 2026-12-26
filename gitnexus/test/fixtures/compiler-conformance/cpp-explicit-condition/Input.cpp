struct Allowed { explicit(false) operator int() const { return 3; } };
struct Explicit { explicit(true) operator int() const { return 1; } };
struct Zero { explicit(0) operator int() const { return 2; } };
struct Sum { explicit(40000 + 0 == 40000) operator int() const { return 4; } };
struct LargerSum { explicit(40000 + 30000 != 70000) operator int() const { return 5; } };
constexpr bool enabled = true;
struct Product { explicit(2 * 3 == 0) operator int() const { return 6; } };
struct Quotient { explicit(9 / 3 == 3) operator int() const { return 7; } };
struct Remainder { explicit(7 % 3 == 0) operator int() const { return 8; } };
struct Mask { explicit((6 & 2) != 0) operator int() const { return 9; } };
struct Selected { explicit(enabled ? false : true) operator int() const { return 10; } };
int selectNumber(int) { return 1; }
int selectNumber(...) { return 2; }
int implicitConversion() { return selectNumber(Allowed{}); }
int explicitConversion() { return selectNumber(Explicit{}); }
int zeroConversion() { return selectNumber(Zero{}); }
int equalSum() { return selectNumber(Sum{}); }
int unequalSum() { return selectNumber(LargerSum{}); }
int product() { return selectNumber(Product{}); }
int quotient() { return selectNumber(Quotient{}); }
int remainderKey() { return selectNumber(Remainder{}); }
int masked() { return selectNumber(Mask{}); }
int selected() { return selectNumber(Selected{}); }
