namespace N {
    public class Item {}
    public class Client {
        public int Pick(Box<Item>[] xs) => 1;
        public int Pick(object xs) => 2;
        public int Nested(Box<Box<Item>>[] xs) => 1;
        public int Nested(object xs) => 2;
    }
}
public class Box<T> {}
namespace M {
    using N;
    public class Item {}
    class Calls {
        public int Same(Client c, Box<N.Item>[] xs) => c.Pick(xs);
        public int Other(Client c, Box<Item>[] xs) => c.Pick(xs);
        public int Match(Client c, Box<Box<N.Item>>[] xs) => c.Nested(xs);
        public int Mismatch(Client c, Box<Box<Item>>[] xs) => c.Nested(xs);
    }
}
