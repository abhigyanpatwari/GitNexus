struct Left {
    static constexpr int pick(int) { return 1; }
};
struct Right {
    static constexpr int pick(int) { return 2; }
};
struct Both : Left, Right { using Right::pick; };

struct Introduced : Left {
    using Left::pick;
    static constexpr int pick(double) { return 3; }
};
struct Hidden : Left {
    static constexpr int pick(double) { return 4; }
};
struct Overloaded {
    static constexpr int pick(int) { return 5; }
    static constexpr int pick(double) { return 6; }
};

using Selected = Both;
typedef Introduced Extended;
using Restricted = Hidden;
using Family = Overloaded;

constexpr int inherited() { return Selected::pick(0); }
constexpr int introduced() { return Extended::pick(0); }
constexpr int own() { return Extended::pick(0.5); }
constexpr int hidden() { return Restricted::pick(0); }
constexpr int integer() { return Family::pick(0); }
constexpr int floating() { return Family::pick(0.5); }

static_assert(inherited() == 2);
static_assert(introduced() == 1);
static_assert(own() == 3);
static_assert(hidden() == 4);
static_assert(integer() == 5);
static_assert(floating() == 6);
