using System.Collections.Generic;
using static Lib.Shelf;
namespace Lib {
    public static class Shelf {
        public class Pick {
            public Pick(string x) { }
            public Pick(object x) { }
        }
    }
}
public class Use {
    public Pick Name() => new Pick(nameof(System.Int32));
    public Pick NameOfPick() => new Pick(nameof(Pick));
    public Pick Generic() => new Pick(nameof(List<int>));
    public Pick Rooted() => new Pick(nameof(global::System.Int32));
    public Pick RootedList() => new Pick(nameof(global::System.Collections.Generic.List<int>));
    public Pick QualifiedList() => new Pick(nameof(System.Collections.Generic.List<int>));
}
