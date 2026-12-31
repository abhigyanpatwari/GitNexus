#include "Types.hpp"

struct User { int save() const { return 1; } };
int B::Box::rightOutOfLine(User* xs, B::Box key) { return xs[key].save(); }
int outside(User* xs, A::Box key) { return xs[key].save(); }
