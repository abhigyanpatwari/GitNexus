struct Wrong {
    static constexpr int run() { return 1; }
};
struct Actual {
    constexpr int run() const { return 2; }
};
using item = Wrong;

constexpr int parameter(Actual item) { return item.run(); }
constexpr int pointer(Actual* item) { return item->run(); }
constexpr int control(Actual value) { return value.run(); }

constexpr int checkPointer() {
    Actual value;
    return pointer(&value);
}

static_assert(parameter(Actual{}) == 2);
static_assert(checkPointer() == 2);
static_assert(control(Actual{}) == 2);
