import 'models.dart';

typedef Missing = Null;

class List<T> {
  Address operator [](int? key) => Address();
}

void withNull(List<User> users, Null key) {
  users[key].save();
}

void withAlias(List<User> users, Missing key) {
  users[key].save();
}
