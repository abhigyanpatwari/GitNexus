namespace Members
{
    public static class Calls
    {
        public static void FirstBase(First d) => d.Stay();
        public static void HiddenProperty(First d) => d.Go();
        public static void HiddenField(Second d) => d.Go();
        public static void HiddenConstant(Both d) => d.Go();
        public static void HiddenNested(Generic<int> d) => d.Go();
        public static void StructInterface(Item d) => d.Mark();
        public static void ViaStruct(Item d) => d.Explicit();
        public static void ViaInterface(IItem d) => d.Explicit();
        public static void GoodMethod(First d) => d.Method(1);
        public static void GoodVariable(First d, int number) => d.Method(number);
        public static void OtherVariable(First d, string text) => d.Method(text);
        public static void OtherArgs(First d) => d.Method("x");
        public static void PrivateBase(First d) => d.Secret();
        public static void ProtectedBase(First d) => d.Family();
        public static void Main()
        {
            var d = new First();
            FirstBase(d); HiddenProperty(d); HiddenField(new Second()); HiddenConstant(new Both());
            HiddenNested(new Generic<int>()); new Outer().InNested(new Outer.Nested());
            StructInterface(new Item()); ViaStruct(new Item()); ViaInterface(new Item()); GoodMethod(d); OtherArgs(d); GoodVariable(d, 1); OtherVariable(d, "text"); PrivateBase(d); ProtectedBase(d);
            d.InFamily(d); d.Raise(d);
        }
    }
}
