part 'custom_list.dart';

class PartUser {
  void save() {}
}

void fromLibrary(List<PartUser> users) {
  users[0].save();
}
