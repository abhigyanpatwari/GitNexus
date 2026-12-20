namespace Library {
    public class Parent { public int Mark(int i) => 1; }
    public class Child : Parent { private int Mark(string s) => 2; }
    public static class Methods {
        public static int Mark(this Child value, string s) => 3;
        public static int AddByte(this Child value, byte b) => 4;
    }
}
