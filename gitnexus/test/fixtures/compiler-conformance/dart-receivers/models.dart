class Address {
  void save() {}
}

class User {
  Address? address;
  void save() {}
}

class Service {
  User getUser() => User();
  User getTyped<T>() => User();
  Future<User> getUserAsync() async => User();
}

class Decoy {
  void save() {}
}
