import 'dart:core' as sdk;

typedef int = sdk.String;

class Tag {
  void save(int value) {}
}

void aliasArgument(sdk.List<Tag> items) {
  items[0].save('ok');
}
