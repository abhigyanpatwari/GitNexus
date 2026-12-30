import 'models.dart';

class List<T> {
  Address operator [](String? key) => Address();
}

void literalName(List<User> users) {
  users['alice'].save();
}

void byName(List<User> users, String key) {
  users[key].save();
}

void nullableName(List<User> users, String? key) {
  users[key].save();
}

void nullName(List<User> users) {
  users[null].save();
}
