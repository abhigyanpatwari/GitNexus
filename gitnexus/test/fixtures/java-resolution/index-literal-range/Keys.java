class User { int save() { return 7; } }
class Keys {
  static int wrongRange(User[] xs) { return xs[0x100000000].save(); }
}
