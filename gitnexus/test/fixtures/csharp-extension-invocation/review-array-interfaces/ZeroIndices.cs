namespace ZeroIndices;
public static class ArrayExtensions {
    public static int GetValue(this int[] xs) => 1;
    public static void SetValue(this int[] xs, int value) { }
}
public class EmptyIndices {
    public object ReadEmpty(int[] xs) => xs.GetValue();
    public void WriteEmpty(int[] xs) => xs.SetValue(1);
}
