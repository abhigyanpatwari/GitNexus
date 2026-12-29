public partial class Split {
    public Other this[int key] => new Other();
}
public class Reader {
    public int SingleKey(Single values) => values[0].Save();
    public int SplitKey(Split values) => values[0].Save();
}
