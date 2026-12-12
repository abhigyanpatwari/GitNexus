namespace Bindings;
public class Rejected {
    public Explicit Missing() => new Explicit();
    public Piece Extra() => new Piece(3);
    public int WrongConstraint(Receiver r, int value) => r.Bound(value);
}
