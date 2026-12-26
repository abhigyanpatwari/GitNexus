import 'models.dart';

void localPromotion(List<User> users, int? input) {
  int? key = input;
  if (key != null) users[key].save();
}

void commentedPromotion(List<User> users, int? input) {
  int /* key */ ? key = input;
  if (key != null) users[key].save();
}

void listPromotion(List<User>? input) {
  List<User> /* list */ ? users = input;
  if (users != null) users[0].save();
}
