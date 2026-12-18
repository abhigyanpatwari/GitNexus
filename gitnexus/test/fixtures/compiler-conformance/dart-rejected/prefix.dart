import 'dart:core' as sdk;
import 'app.dart';

void prefixedList(sdk.List<Writer>? writers) {
  writers[0].write();
}

void prefixedString(sdk.List<Writer> writers, sdk.String key) {
  writers[key].write();
}

void prefixedLocal(sdk.List<Writer> writers) {
  sdk.String key = 'one';
  writers[key].write();
}

void prefixedNullable(sdk.List<Writer> writers, sdk.int? key) {
  writers[key].write();
}

typedef Key = sdk.String;

void prefixedAlias(sdk.List<Writer> writers, Key key) {
  writers[key].write();
}
