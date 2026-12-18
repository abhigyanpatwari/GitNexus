using System.Collections.Generic;
namespace Other {
    namespace System { public class Object {} }
    public class Target {
        public int Pick(System.Object x) => 1;
        public int Pick(List<string> x) => 2;
        public int Pick(object x) => 3;
        public int Only(System.Object x) => 1;
        public int Only(List<string> x) => 2;
    }
    public class Use {
        public int Real(Target t, List<int> xs) => t.Pick(xs);
        public int Wrong(Target t, List<int> xs) => t.Only(xs);
    }
}
