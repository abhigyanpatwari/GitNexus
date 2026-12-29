using System.Collections.Generic;
public class Target {
    public int QualifiedObject(System.Object x) => 1;
    public int QualifiedObject(List<string> x) => 2;
    public int KeywordObject(object x) => 3;
    public int KeywordObject(List<string> x) => 4;
    public int GlobalObject(global::System.Object x) => 5;
    public int GlobalObject(List<string> x) => 6;
    public int NullableObject(System.Object? x) => 7;
    public int NullableObject(List<string> x) => 8;
    public int ExactList(System.Object x) => 9;
    public int ExactList(List<int> x) => 10;
    public int Inside(List<int> xs) => QualifiedObject(xs);
}
public class Use {
    public int Qualified(Target t, List<int> xs) => t.QualifiedObject(xs);
    public int Builtin(Target t, List<int> xs) => t.KeywordObject(xs);
    public int Global(Target t, List<int> xs) => t.GlobalObject(xs);
    public int Nullable(Target t, List<int> xs) => t.NullableObject(xs);
    public int Exact(Target t, List<int> xs) => t.ExactList(xs);
}
