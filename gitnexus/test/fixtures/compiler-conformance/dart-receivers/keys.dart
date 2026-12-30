import 'list_alias.dart' as keys;
import 'models.dart';

void qualifiedAliasKey(List<User> users, keys.List<String> key) {
  users[key].save();
}
