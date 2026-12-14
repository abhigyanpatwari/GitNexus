import 'models.dart';

void checked(List<User> users, int? key) {
  if (key != null) {
    final size = users.length;
    if (size > key) users[key].save();
  }
}
