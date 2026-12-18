import 'dart:core' as sdk;
import 'models.dart';

class int {}

void coreKey(sdk.List<User> users, sdk.int key) {
  users[key].save();
}

void localKey(sdk.List<User> users, sdk.int input) {
  sdk.int key = input;
  users[key].save();
}

void promotedKey(sdk.List<User> users, sdk.int? input) {
  sdk.int? key = input;
  if (key != null) users[key].save();
}

void guardedKey(sdk.List<User> users, sdk.int? key) {
  if (key != null) users[key].save();
}
