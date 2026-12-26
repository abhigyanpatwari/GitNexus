namespace A {
    public class Model { public int Hit() => 1; }
    public class Box<T> { public T Value {get;} public T Load()=>Value; }
}
namespace Other {
    using A;
    public class Model { public int Hit() => 2; }
    public class Calls {
        public int Qualified(Box<A.Model> box) => box.Value.Hit();
        public int Own(Box<Model> box) => box.Load().Hit();
        public int Written(Box<global::A.Model> box) => box.Value.Hit();
        public int Unknown<U>(Box<U> box) => box.Value.Hit();
    }
}
