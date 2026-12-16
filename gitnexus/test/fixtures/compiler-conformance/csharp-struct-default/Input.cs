public struct Point {
 public readonly int X;
 public Point() { X = 42; }
}
public class Calls {
 public static Point Make() => new Point();
 public static Point Zero() => default(Point);
 public const int Value = 42;
 public int Choose(byte b) => 1;
 public int Choose(string s) => 2;
 public int FromField() => Choose(Calls.Value);
}
