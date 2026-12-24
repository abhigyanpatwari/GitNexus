namespace A {
    public static class ExtA { public static int InParent(this Entity x) => 1; }
}
namespace A.B {
    public static class ExtB { public static int InChild(this Entity x) => 2; }
}
public class Entity {}
namespace Client {
    using A.B;
    class Calls {
        int Accept(Entity x) => x.InChild();
        int Reject(Entity x) => x.InParent();
    }
}
namespace Direct {
    using A;
    class Uses {
        int Accept(Entity x) => x.InParent();
    }
}
