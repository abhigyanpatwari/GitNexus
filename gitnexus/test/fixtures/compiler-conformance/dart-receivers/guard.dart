import r'models.dart';

void checked(List<User> users, int? key) {
  if (key != null) {
    final size = users.length;
    if (size > key) users[key].save();
  }
}

void promoted(List<User> users, num key) {
  if (key is int) users[key].save();
}

void bounded(List<User> users, Object key) {
  if (key is int && key >= 0) users[key].save();
}

void conditionalIndex(List<User?>? users) {
  users?[0]?.save();
  users?[0]!.save();
}
