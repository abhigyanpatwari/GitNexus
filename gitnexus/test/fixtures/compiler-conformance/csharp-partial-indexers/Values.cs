public class Row {
    public int Save() => 1;
}
public class Other {
    public int Save() => 2;
}
public partial class Single {
    public Row this[int key] => new Row();
}
public partial class Split {
    public int Count => 1;
}
