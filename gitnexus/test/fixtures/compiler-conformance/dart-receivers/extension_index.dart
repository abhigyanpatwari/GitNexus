import 'dart:core' as sdk;
import 'models.dart';

extension type List<T>(sdk.int value) implements sdk.int {}

void wrappedKey(sdk.List<User> users, List<User> key) {
  users[key].save();
}
