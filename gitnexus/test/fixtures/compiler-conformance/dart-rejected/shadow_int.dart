import 'dart:core' as sdk;
import 'app.dart';

class int {}

typedef Key = int;

void shadow(sdk.List<Writer> writers, int key) {
  writers[key].write();
}

void localShadow(sdk.List<Writer> writers, int input) {
  int key = input;
  writers[key].write();
}

void aliasShadow(sdk.List<Writer> writers, Key key) {
  writers[key].write();
}

class List<T> {
  Writer operator [](int key) => throw 0;
}

void shadowedFormal(List<Reader> readers) {
  readers[0].write();
}
