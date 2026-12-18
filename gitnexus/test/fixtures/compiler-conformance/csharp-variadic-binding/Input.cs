public class Target {
  public void Pick(params long[] xs) {}
  public void Pick(params object[] xs) {}
  public void Integers() => Pick(1, 2, 3);
  public void Text() => Pick("a", "b", "c");
  public void OneInt() => Pick(1);
  public void OneText() => Pick("a");
  public void Numbers(long[] values) => Pick(values);
  public void Words(string[] words) => Pick(words);
  public void Empty() => Pick();
  public static void BareBad() => Pick(1, 2, 3);
  public static void QualifiedBad() => Target.Pick(1, 2, 3);
  public static void ReceiverGood(Target t) => t.Pick(1, 2, 3);
}

public class Mixed {
  public void Many(params long[] xs) {}
  public static void Many(object a, object b) {}
  public static void BareStatic() => Many(1, 2);
  public void Qualified() => Mixed.Many(1, 2);
  public void Local() => Many(1, 2);
  public void InstanceBad() => this.Many("a", "b");
}
