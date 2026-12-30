part of 'with_part.dart';

class PartAddress {
  void save() {}
}

class List<T> {
  PartAddress operator [](int index) => PartAddress();
}
