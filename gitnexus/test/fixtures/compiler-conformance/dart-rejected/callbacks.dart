import 'app.dart';

typedef Callback = int Function();
typedef int Legacy();

void explicitKey(List<Writer> writers, int Function() key) {
  writers[key].write();
}

void localKey(List<Writer> writers) {
  int Function() key = () => 0;
  writers[key].write();
}

void genericKey(List<Writer> writers, T Function<T>(T) key) {
  writers[key].write();
}

void nullableKey(List<Writer> writers, int Function()? key) {
  writers[key!].write();
}

void callbackKey(List<Writer> writers, Callback key) {
  writers[key].write();
}

void legacyKey(List<Writer> writers, Legacy key) {
  writers[key].write();
}

void shorthandKey(List<Writer> writers, int key()) {
  writers[key].write();
}

void collectionKey(List<Writer> writers, List<int> Function() key) {
  writers[key].write();
}
