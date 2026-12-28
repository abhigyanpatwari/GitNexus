import 'dart:core' show int;
import 'dart:core' as sdk show List;
import 'models.dart';

class List<T> {
  Address operator [](int index) => Address();
}

void shadowed(List<User> users) {
  users[0].save();
}

void nullAware(List<User>? users) {
  users?[0].save();
}

void promoted(List<User>? users) {
  if (users != null) users[0].save();
}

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
