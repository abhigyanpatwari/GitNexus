class IntWriter {
  void write(int value) {}
}

class Token {}

void classKey(List<IntWriter> writers, Token key) {
  writers[key].write(1);
}

void stringValue(List<IntWriter> writers) {
  writers[0].write('bad');
}

void boolValue(List<IntWriter> writers) {
  writers[0].write(true);
}

void extraValue(List<IntWriter> writers) {
  writers[0].write(1, 2);
}

void missingValue(List<IntWriter> writers) {
  writers[0].write();
}

void unknownLabel(List<IntWriter> writers) {
  writers[0].write(1, label: true);
}

void assertedWrongKey(List<IntWriter?> writers, String? key) {
  writers[key!]!.write(1);
}

void uncheckedContainer(List<IntWriter?>? writers) {
  writers[0]!.write(1);
}

void wrongOuterKey(List<List<IntWriter?>> writers, String key) {
  (writers[key][0])!.write(1);
}

void nullValue(List<IntWriter> writers) {
  writers[0].write(null);
}
