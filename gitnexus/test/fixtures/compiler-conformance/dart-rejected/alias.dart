import 'app.dart';

typedef String = double;

void aliasedListKey(List<Writer> writers, String key) {
  writers[key].write();
}
