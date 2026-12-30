import 'models.dart';

typedef String = int;

void aliasedIndex(List<User> users, String key) {
  users[key].save();
}
