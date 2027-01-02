package app;

import java.util.*;

// `list` is the field (User) unless the pattern variable (Other) is in scope.
class Main {
  private List<User> list;
  Object next() { return null; }

  void forAfter(Object v) { for (; !(v instanceof Others list); ) { v = next(); } list.get(0).save(); }
  void forBody(Object v) { for (; v instanceof Others list; ) { list.get(0).save(); v = next(); } }
  void forUpdate(Object v) { for (; v instanceof Others list; list.get(0).save()) { v = next(); } }
  void forBreak(Object v) { for (; !(v instanceof Others list); ) { if (v == null) break; v = next(); } list.get(0).save(); }
  void forNested(Object v) { for (;;) { for (; !(v instanceof Others list); ) v = next(); list.get(0).save(); } }
  void forInIf(Object v) { if (v != null) for (; !(v instanceof Others list); ) v = next(); list.get(0).save(); }
  void forInElse(Object v) { if (v == null) for (; !(v instanceof Others list); ) v = next(); else list.get(0).save(); }
  void whileAfter(Object v) { while (!(v instanceof Others list)) { v = next(); } list.get(0).save(); }
  void whileBreak(Object v) { while (!(v instanceof Others list)) { break; } list.get(0).save(); }
  void whileInnerBreak(Object v) { while (!(v instanceof Others list)) { while (v == null) { break; } v = next(); } list.get(0).save(); }
  void whileOuterBreak(Object v) { outer: while (v != null) { while (!(v instanceof Others list)) { if (v == this) break outer; v = next(); } list.get(0).save(); } }
  void whileLabel(Object v) { loop: while (!(v instanceof Others list)) { v = next(); } list.get(0).save(); }
  void whileLabelBreak(Object v) { loop: while (!(v instanceof Others list)) { if (v == null) break loop; v = next(); } list.get(0).save(); }
  void whileLabels(Object v) { a: b: while (!(v instanceof Others list)) { v = next(); } list.get(0).save(); }
  void whileOtherLabel(Object v) { loop: while (!(v instanceof Others list)) { new Object() { void run() { loop: while (true) { break loop; } } }; v = next(); } list.get(0).save(); }
  void doAfter(Object v) { do { v = next(); } while (!(v instanceof Others list)); list.get(0).save(); }
  void doBody(Object v) { do { list.get(0).save(); v = next(); } while (!(v instanceof Others list)); }
  void doBreak(Object v) { do { if (v == null) break; v = next(); } while (!(v instanceof Others list)); list.get(0).save(); }
  void doLabel(Object v) { loop: do { v = next(); } while (!(v instanceof Others list)); list.get(0).save(); }
  void ifLabel(Object v) { done: if (!(v instanceof Others list)) return; list.get(0).save(); }
  void ifLabelBreak(Object v) { done: { if (!(v instanceof Others list)) break done; list.get(0).save(); } }
  void ifLabelOwnBreak(Object v) { done: if (!(v instanceof Others list)) break done; list.get(0).save(); }
  void ifEndless(Object v) { if (!(v instanceof Others list)) { while (true) { next(); } } list.get(0).save(); }
  void ifEndlessFor(Object v) { if (!(v instanceof Others list)) for (;;) { next(); } list.get(0).save(); }
  void ifEndlessDo(Object v) { if (!(v instanceof Others list)) do { next(); } while (true); list.get(0).save(); }
  void ifDoReturn(Object v) { if (!(v instanceof Others list)) do { return; } while (v != null); list.get(0).save(); }
  void ifDoContinue(Object v) { if (!(v instanceof Others list)) do { if (v == this) continue; return; } while (v != null); list.get(0).save(); }
  void ifEndlessBreak(Object v) { if (!(v instanceof Others list)) { while (true) { break; } } list.get(0).save(); }
  void ifLabelledJump(Object v) { if (!(v instanceof Others list)) { end: { return; } } list.get(0).save(); }
  void ifLabelledBlock(Object v) { if (!(v instanceof Others list)) { end: { if (v == null) break end; return; } } list.get(0).save(); }
  void ifSwitch(Object v, int n) { if (!(v instanceof Others list)) { switch (n) { case 1: return; default: throw new RuntimeException(); } } list.get(0).save(); }
  void ifSwitchRules(Object v, int n) { if (!(v instanceof Others list)) { switch (n) { case 1 -> { return; } default -> throw new RuntimeException(); } } list.get(0).save(); }
  void ifSwitchBreak(Object v, int n) { if (!(v instanceof Others list)) { switch (n) { case 1: break; default: return; } } list.get(0).save(); }
  void ifSwitchNoDefault(Object v, int n) { if (!(v instanceof Others list)) { switch (n) { case 1: return; } } list.get(0).save(); }
  void ifElse(Object v) { if (v instanceof Others list) { v = null; } else { return; } list.get(0).save(); }
  void groupAfter(Object v, int n) { switch (n) { case 1: while (!(v instanceof Others list)) v = next(); list.get(0).save(); break; default: list.get(0).save(); } }
  Main(Object v) { while (!(v instanceof Others list)) { v = next(); } list.get(0).save(); }
}
