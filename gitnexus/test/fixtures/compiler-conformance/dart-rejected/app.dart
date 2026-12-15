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

List<Writer>? maybeWriters() => null;

void uncheckedResult() {
  maybeWriters()[0].write();
}

void uncheckedList(List<Writer>? writers) {
  writers[0].write();
}

void futureKey(List<Writer> writers, Future<Writer> future) {
  writers[future].write();
}

void futureIntKey(List<Writer> writers, Future<int> input) {
  Future<int> key = input;
  writers[key].write();
}

void assertedStringKey(List<Writer> writers, String? key) {
  writers[key!].write();
}

void voidParameter(List<Writer> writers, void key) {
  writers[key].write();
}

void voidLocal(List<Writer> writers) {
  void key = 0;
  writers[key].write();
}

void uncheckedElement(List<Writer?>? writers) {
  writers?[0].write();
}
