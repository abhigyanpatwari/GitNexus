import 'models.dart';

typedef Count = int;
typedef String = Count;

void indirectAlias(List<User> users, String key) {
  users[key].save();
}
