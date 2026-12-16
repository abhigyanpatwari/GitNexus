import 'dart:core' as sdk;

typedef int = sdk.String;

class Tag {
  void save(int value) {}
}

void aliasArgument(sdk.List<Tag> items) {
  items[0].save('ok');
}

typedef Key = sdk.int;

void aliasIndex(sdk.List<Tag> items, Key index) {
  items[index].save('ok');
}
