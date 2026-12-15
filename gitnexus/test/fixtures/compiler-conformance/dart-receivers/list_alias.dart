import 'dart:core' hide List;
import 'dart:core' as sdk show List;
import 'models.dart';

typedef List<T> = int;

void aliasKey(sdk.List<User> users, List<String> key) {
  users[key].save();
}

void callbackTypeArgument(sdk.List<User> users, List<int Function()> key) {
  users[key].save();
}
