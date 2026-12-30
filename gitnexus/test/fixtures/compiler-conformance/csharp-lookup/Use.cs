using Library;
class Use {
    int ParentMethod(Child x) => x.Mark(1);
    int ExtensionMethod(Child x) => x.Mark("one");
    int ByteArgument(Child x, byte b) => x.AddByte(b);
}
