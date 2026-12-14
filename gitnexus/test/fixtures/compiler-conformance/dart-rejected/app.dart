class Reader {}

class Writer {
  void write() {}
}

void invalid(Reader reader) {
  reader.write();
}

void nullableIndex(List<Writer> writers, int? key) {
  writers[key].write();
}

void nullableString(List<Writer> writers, String? value) {
  String? key = value;
  writers[key].write();
}

void nullableList(List<Writer> writers, List<int>? key) {
  writers[key].write();
}

void rawList(List<Writer> writers, List key) {
  writers[key].write();
}

void mapKey(List<Writer> writers, Map key) {
  writers[key].write();
}

void setKey(List<Writer> writers, Set<int> key) {
  writers[key].write();
}

void nullableElement(List<Writer?> writers) {
  writers[0].write();
}
