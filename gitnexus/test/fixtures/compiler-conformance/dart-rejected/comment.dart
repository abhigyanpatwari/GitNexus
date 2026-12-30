import 'app.dart';

void nullableKey(List<Writer> writers, int? input) {
  int? key = input;
  writers[key].write();
}

void commentedKey(List<Writer> writers, int? input) {
  int /* key */ ? key = input;
  writers[key].write();
}

void commentedList(List<Writer>? input) {
  List<Writer> /* list */ ? writers = input;
  writers[0].write();
}

List<Writer> /* result */ ? loadWriters() => null;

void commentedResult() {
  loadWriters()[0].write();
}
