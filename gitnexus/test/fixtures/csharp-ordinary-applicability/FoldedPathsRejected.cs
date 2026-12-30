namespace PathDispatch;
public class Rejected {
    public string WrongFirst(First other) => other.Next("one").Next("two").Put(2);
    public string WrongSecond(First other) => other.Next(1).Next(2).Put(2);
    public string Wrong<U>(Container<int> other, U x) => other.Value.Put(x);
    public string Different<U,V>(Container<U> other, V x) => other.Value.Put(x);
    public string Inherited(Derived other) => other.Target.Put("x");
    public Check<int> Factory(int i) => new();
    public string MissingArg() => this.Factory().Put(5);
    public string BadFactory() => this.Factory("x").Put(5);
}
