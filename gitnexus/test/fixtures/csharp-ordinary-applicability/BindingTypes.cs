global using ReceiverAlias = Bindings.Receiver;
namespace Other { public class ReceiverAlias { public int ViaAlias() => -1; } }
namespace Bindings {
    public class Receiver {
        public int ViaAlias() => 1;
        public int Take(Piece p) => 2;
        public int Matrix(object[,] values) => 4;
    }
    public partial class Piece { }
    public partial class Explicit { public Explicit(int value) { } }
    public record Item { }
    public record class Token;
    public class Parent { }
    public interface IThing { }
    public class Child : Parent, IThing { }
    public class Box<T> { public int Put(T value) => 5; }
    public static class Methods {
        public static int Bound<T>(this Receiver r, T value) where T : class => 6;
    }
}
