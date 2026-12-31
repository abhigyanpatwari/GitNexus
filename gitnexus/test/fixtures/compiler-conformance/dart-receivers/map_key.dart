import 'dart:core';
import 'dart:core' as sdk;
import 'models.dart';

class List<T> {
  Address operator [](Map<String, int> key) => Address();
}

void byMap(List<User> users, Map<String, int> key) {
  users[key].save();
}

void byPrefix(List<User> users, sdk.Map<sdk.String, int> key) {
  users[key].save();
}
