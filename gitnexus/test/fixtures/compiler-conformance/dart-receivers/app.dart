import 'dart:core';
import 'dart:core' as sdk show List, int;
import 'models.dart';

void plain(Service svc) {
  svc.getUser().save();
}

void asserted(Service svc) {
  svc.getUser().address!.save();
}

void optional(Service svc) {
  svc.getUser().address?.save();
}

void typed(Service svc) {
  svc.getTyped<User>().save();
}

void indexed(List<User> repos) {
  repos[0].save();
}

void guardedElement(List<User?> users) {
  users[0]!.save();
  users[0]?.save();
}

void assertedIndex(List<User> repos, int? key) {
  repos[key!].save();
}

void promotedIndex(List<User> repos, int? key) {
  if (key != null) repos[key].save();
}

void checkedWithLocal(List<User> users, int? key) {
  if (key != null) {
    final count = users.length;
    users[key].save();
    print(count);
  }
}

List<User>? maybeUsers() => null;

void assertedList() {
  maybeUsers()![0].save();
}

void conditionalList() {
  maybeUsers()?[0].save();
}

void guardedBoth(List<User?>? users) {
  users![0]?.save();
}

void guardedKeyAndElement(List<User?>? users, int? key) {
  users![key!]!.save();
}

void qualified(sdk.List<User> repos) {
  repos[0].save();
}

void checkedPrefix(sdk.List<User>? input, sdk.int? key) {
  sdk.List<User>? users = input;
  users![key!].save();
}

sdk.List<User> fetch() => <User>[];

class Directory {
  sdk.List<User> entries() => <User>[];
}

void results(Directory directory) {
  fetch()[0].save();
  directory.entries()[0].save();
}

Future<void> awaited(Service svc) async {
  (await svc.getUserAsync()).save();
}

void cascade(Service svc) {
  svc.getUser()..save()..save();
}
