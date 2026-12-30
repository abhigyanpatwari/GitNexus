import 'left.dart' as left;
import 'right.dart' as right;

void write(left.Store first, right.Store second) {
  /* 🧭 */ first.commit(); second.commit(); first.commit();
}
