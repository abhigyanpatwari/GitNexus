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
