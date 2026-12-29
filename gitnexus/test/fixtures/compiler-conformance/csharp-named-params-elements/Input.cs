public class Pack {
 public Pack(params int[] items) {}
 public static int M(params int[] items) => 0;
 public Pack A() => new Pack(items: 1);
 public Pack B() => new Pack(items: new int[] { 1 });
 public int C() => M(items: 1);
 public int D() => M(items: new int[] { 1 });
}
