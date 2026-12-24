namespace Here {
    public class Target {}
    public class Info { public Target Value => new Target(); }
    public class Client {
        public void Take(Target v) {}
        public void Take(object v) {}
        public void Run(Info i) => Take(i.Value);
    }
}
namespace Away {
    using Target = System.String;
    public class Other { public Target Label; }
}
