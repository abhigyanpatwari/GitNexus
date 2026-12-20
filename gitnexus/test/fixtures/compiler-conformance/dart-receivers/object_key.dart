import 'models.dart';

class Box {
  Address operator [](Object key) => Address();
}

class Key {}

class ChildKey extends Key {}

class Table<T> {
  Address operator [](Key key) => Address();
}

void literalKey(Box box) {
  box['name'].save();
}

void typedKey(Box box, String name) {
  box[name].save();
}

void childKey(Table<User> table, ChildKey key) {
  table[key].save();
}
