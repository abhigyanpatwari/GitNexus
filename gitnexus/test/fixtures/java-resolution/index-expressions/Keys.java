import java.util.*;
class User { int save() { return 7; } }
class Keys {
  static int validCast(User[] xs, long k) { return xs[(int) k].save(); }
  static int wrongCast(User[] xs, int k) { return xs[(long) k].save(); }
  static int wrongNested(User[][] xs) { return xs[0][(boolean) true].save(); }
  static int wrongArray(User[] xs) { return xs[new int[0]].save(); }
  static int wrongString(User[] xs) { return xs[new String()].save(); }
  static int goodCall(User[] xs) { return xs[good()].save(); }
  static int good() { return 0; }
  static int wrongCall(User[] xs) { return xs[(boolean) bad()].save(); }
  static boolean bad() { return false; }
  static int validHex(User[] xs) { return xs[0xfeed].save(); }
  static int wrongLambda(User[] xs) { return xs[() -> 0].save(); }
  static int rightBox(User[] xs, Integer k) { return xs[k].save(); }
  enum Kind { One; final int offset = 0; }
  static int wrongEnum(User[] xs) { return xs[Kind.One].save(); }
  static int wrongNestedEnum(User[][] xs) { return xs[0][Kind.One].save(); }
  static int goodEnumField(User[] xs) { return xs[Kind.One.offset].save(); }
  static int wrongFormatted(User[][] xs, int n) { return xs[0]["%s".formatted(n)].save(); }
  static int goodLength(User[] xs) { return xs["s".length()].save(); }
  static int rightNeg(User[] xs) { return xs[-1].save(); }
  static int wrongLong(User[] xs) { return xs[(1L)].save(); }
  static int wrongRefCast(User[] xs, Object k) { return xs[(String) k].save(); }
  static int goodBoxCast(User[] xs, Object k) { return xs[(java.lang.Integer) k].save(); }
  static <T extends Integer> int goodBoundCast(User[] xs, Object k) { return xs[(T) k].save(); }
  static <T extends Number> int wrongBoundCast(User[] xs, Object k) { return xs[(T) k].save(); }
}
