constexpr bool enabled = true;
constexpr bool disabled = false;

struct Implicit {
    enum { enabled = false };
    explicit(enabled) operator int() const { return 1; }
};
struct Explicit {
    enum Options { disabled = true };
    explicit(disabled) operator int() const { return 1; }
};
struct Scoped {
    enum class Options { enabled = false };
    explicit(enabled) operator int() const { return 1; }
};
struct Unrelated {
    explicit(disabled) operator int() const { return 1; }
};
int numeric(int) { return 1; }
int numeric(...) { return 2; }
int memberFalse() { return numeric(Implicit{}); }
int memberTrue() { return numeric(Explicit{}); }
int scopedMember() { return numeric(Scoped{}); }
int siblingMember() { return numeric(Unrelated{}); }
