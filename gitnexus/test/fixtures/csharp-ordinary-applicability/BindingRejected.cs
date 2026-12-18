namespace Bindings;
public class Rejected {
    public Explicit Missing() => new Explicit();
    public Explicit WrongArgument() => new Explicit("text");
    public Explicit WrongLabel() => new Explicit(other: 1);
    public Item BadItem() => new Item(4);
    public Token BadToken() => new Token(4);
    public Piece Extra() => new Piece(3);
    public int WrongConstraint(Receiver r, int value) => r.Bound(value);
}
