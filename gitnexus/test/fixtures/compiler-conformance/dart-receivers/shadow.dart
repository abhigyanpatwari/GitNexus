import 'dart:core' as sdk show List;
import 'models.dart';

class List<T> {}

void parameter(sdk.List<User> users) {
  users[0].save();
}

void local(sdk.List<User> input) {
  sdk.List<User> users = input;
  users[0].save();
}

sdk.List<User> loadUsers() => <User>[];

void returned() {
  loadUsers()[0].save();
}
