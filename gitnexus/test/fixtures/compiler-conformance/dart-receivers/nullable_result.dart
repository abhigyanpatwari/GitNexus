import 'models.dart';

class List<T> {
  Address? operator [](String key) => key.isEmpty ? null : Address();
}

void conditional(List<User> users) {
  users['alice']?.save();
}

void asserted(List<User> users) {
  users['alice']!.save();
}
