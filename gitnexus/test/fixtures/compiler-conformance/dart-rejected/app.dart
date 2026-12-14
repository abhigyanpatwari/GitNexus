class Reader {}

class Writer {
  void write() {}
}

void invalid(Reader reader) {
  reader.write();
}
