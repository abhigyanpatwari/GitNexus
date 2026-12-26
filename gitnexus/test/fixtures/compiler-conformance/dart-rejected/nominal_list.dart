import 'dart:core' as sdk;
import 'app.dart';

class List<T> {}

void nominalList(sdk.List<Writer> writers, List<Writer> key) {
  writers[key].write();
}
