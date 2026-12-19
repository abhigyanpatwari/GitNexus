class Total {
  void save(int amount) {}
}

class Caption {
  void save(String label) {}
}

class Ratio {
  void save(double value) {}
}

class Payload {
  void save(Object value) {}
}

typedef IntegerKey = int;

extension type RowOffset(int value) implements IntegerKey {}

void numberValue(List<Total> items) {
  items[0].save(1);
}

void textValue(List<Caption> items) {
  items[0].save('label');
}

void doubleContext(List<Ratio> items) {
  items[0].save(1);
}

void generalType(List<Payload> items) {
  items[0].save('value');
}

void implementedAlias(List<Total> items, RowOffset key) {
  items[key].save(1);
}

void groupedNested(List<List<Total?>> items, int key) {
  (items[key][0])!.save(1);
}

class OptionalTotal {
  void save(int? amount) {}
}

void nullableValue(List<OptionalTotal> items) {
  items[0].save(null);
}
