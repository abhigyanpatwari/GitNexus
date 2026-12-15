using System.Linq;
namespace Bindings;
public partial class Piece { }
public partial class Explicit { }
public class Calls {
    private string text = "example";
    private int Pick(string value) => 7;
    private int Pick(int value) => 8;
    public int Alias(ReceiverAlias r) => r.ViaAlias();
    public int Implicit(Receiver r) => r.Take(new Piece());
    public Piece DefaultPiece() => new Piece();
    public Explicit WithArgument() => new Explicit(1);
    public Explicit NamedArgument() => new Explicit(value: 1);
    public Item MakeItem() => new Item();
    public Token MakeToken() => new Token();
    public int Derived(Box<Parent> box, Child value) => box.Put(value);
    public int Implemented(Box<IThing> box, Child value) => box.Put(value);
    public int ClassBound(Receiver r, object value) => r.Bound(value);
    public int Covariant(Receiver r, string[,] items) => r.Matrix(items);
    public int Query(int[] values) => (from item in values select Pick(text)).First();
    public int After(int[] values) {
        var q = from text in values select text;
        return Pick(text);
    }
}
