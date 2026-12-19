struct Name { operator int() const { return 7; } };
int pick(int) { return 1; }
int pick(const char*) { return 2; }
struct Member {
  int before() { return pick(Name()); }
  static const char* Name() { return "x"; }
};
struct LaterMember {
  int f() { return pick(Nested()); }
  struct Nested { operator int() const { return 3; } };
};
int main() { return Member{}.before() == 2 && LaterMember{}.f() == 1 ? 0 : 1; }
