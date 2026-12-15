import java.math.BigInteger;
class User {
  void save() {}
  public User clone() { return this; }
  public String toString() { return "user"; }
  void getClass() {}
}
class Other { void save() {} }
class List<T> { void save() {} }
class App {
  User[] field;
  User[] getUsers() { return field; }
  User trailingReturn()[] { return field; }
  void parameter(User[] users) { users[0].save(); }
  void trailingParameter(User users[]) { users[0].save(); }
  void varargs(User... users) { users[0].save(); }
  void local() { User[] users = null; users[0].save(); }
  void trailingLocal() { User users[] = null; users[0].save(); }
  void mixedScalar() { User first = null, second[] = null; first.save(); }
  void mixedArray() { User first = null, second[] = null; second[0].save(); }
  void mixedDimensions() { User[] first = null, second[] = null; first[0].save(); }
  void fieldElement() { this.field[0].save(); }
  void methodElement() { getUsers()[0].save(); }
  void trailingMethodElement() { trailingReturn()[0].save(); }
  void unindexed(User[] users) { users.save(); }
  void partial(User[][] users) { users[0].save(); }
  void mixedPartial() { User[] first = null, second[] = null; second[0].save(); }
  void listIndex(List<User> users) { users[0].save(); }
  void cloneArray(User[] users) { users.clone(); }
  void stringifyArray(User[] users) { users.toString(); }
  void classArray(User[] users) { users.getClass(); }
  void iterateArray(User[] users) { for (var user : users) user.save(); }
  void iterateList(java.util.List<User> users) { for (var user : users) user.save(); }
  void nested(User[][] users) { users[0][0].save(); }
  void nestedLocal() { User[][] users = null; users[0][0].save(); }
  void nestedTrailing(User[] users[]) { users[0][0].save(); }
  void nestedDeep(User[][][] users) { users[0][0][0].save(); }
  void nestedPartial(User[][][] users) { users[0][0].save(); }
  void invalidBoolean(User[] v) { v[true].save(); }
  void invalidString(User[] v) { v["bad"].save(); }
  void invalidNull(User[] v) { v[null].save(); }
  void invalidFloat(User[] v) { v[1.5].save(); }
  void invalidLong(User[] v) { v[1L].save(); }
  void invalidFirst(User[][][] v, boolean key) { v[key][0][0].save(); }
  void invalidMiddle(User[][][] v, long key) { v[0][key][0].save(); }
  void invalidLast(User[][][] v, String key) { v[0][0][key].save(); }
  void invalidLocal(User[] v) { long key = 0; v[key].save(); }
  void invalidField() { this.field[null].save(); }
  void invalidProducer() { getUsers()[false].save(); }
  void validNarrow(User[][][] v, byte b, Character c, Integer i) { v[b][c][i].save(); }
  void validExpression(User[] v, int i) { v[i + 1].save(); }
  void validProducer(short i) { getUsers()[i].save(); }
  <String extends Integer> void validTypeParameter(User[] v, String i) { v[i].save(); }
  void validCharLiteral(User[] v) { v['a'].save(); }
  User[][] getGrid() { return null; }
  void validNestedProducer(int i) { getGrid()[i][0].save(); }
  void invalidNestedProducer(boolean i) { getGrid()[0][i].save(); }
  void invalidClass(User[] v, Key i) { v[i].save(); }
  void invalidEnum(User[] v, Flag i) { v[i].save(); }
  <Key extends Integer> void validShadowedClass(User[] v, Key i) { v[i].save(); }
  long wideKey;
  char narrowKey;
  void invalidFieldIndex(User[] v) { v[wideKey].save(); }
  void validFieldIndex(User[] v) { v[narrowKey].save(); }
  void invalidShadowedBox(User[] v) { class Integer {} Integer key = null; v[key].save(); }
  void invalidQualifiedBig(User[] v, java.math.BigInteger key) { v[key].save(); }
  void invalidQualifiedBuilder(User[] v, java.lang.StringBuilder key) { v[key].save(); }
  void validQualifiedInteger(User[] v, java.lang.Integer key) { v[key].save(); }
  void invalidImportedSimple(User[] v, BigInteger key) { v[key].save(); }
  void invalidParameterized(User[] v, List<String> key) { v[key].save(); }
  void invalidSimplePlatform(User[] v, StringBuilder key) { v[key].save(); }
  <K> void invalidUnbounded(User[] v, K key) { v[key].save(); }
  <K extends Long> void invalidLongBound(User[] v, K key) { v[key].save(); }
  <List extends Integer> void validShadowedTypeName(User[] v, List key) { v[key].save(); }
  <K extends Integer> void validIntBound(User[] v, K key) { v[key].save(); }
}
class OuterInt<A extends Integer, K extends A> {
  <A extends Long> void validOuterBound(User[] v, K key) { v[key].save(); }
}
class OuterLong<A extends Long, K extends A> {
  <A extends Integer> void invalidOuterBound(User[] v, K key) { v[key].save(); }
}
class Key {}
enum Flag { VALUE }
@SuppressWarnings("removal")
class ConstructedKeys {
  void invalidShadowedCreation(User[] v) { class Integer {} v[new Integer()].save(); }
  void validQualifiedCreation(User[] v) { class Integer {} v[new java.lang.Integer(0)].save(); }
  void validSimpleCreation(User[] v) { v[new Integer(0)].save(); }
}
