public sealed class Check<T> { public int Put(T value) => 3; }
public class First { public Second Next(int i) => new(); }
public class Second { public Check<int> Next(string text) => new(); }
public class Use {
    public int Repeated(First x) => x.Next(1).Next("two").Put(3);
}
