namespace Members
{
    public class Overloads
    {
        public static string Choose(int value) => "static int";
        public static string Choose(long value) => "static long";
        public static string Empty(int value = 0) => "static optional";
        public static string Empty(params string[] values) => "static params";
        public static string Mixed(int value) => "static int";
        public string Mixed(long value) => "instance long";
    }
    public static class OverloadExtensions
    {
        public static string Choose(this Overloads receiver, int value) => "extension";
        public static string Empty(this Overloads receiver) => "empty extension";
        public static string Mixed(this Overloads receiver, int value) => "extension";
    }
    public class OverloadCalls
    {
        public string StaticGroup(Overloads d) => d.Choose(1);
        public string NoArgs(Overloads d) => d.Empty();
        public string MixedGroup(Overloads d) => d.Mixed(1);
        public string InstanceOnly(Overloads d, long x) => d.Mixed(x);
    }
}
