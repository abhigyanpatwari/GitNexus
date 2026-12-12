using Alias = A.User;
class Witness {
 public string Number(Store<int> r) => r.Put(1);
 public string Qualified(Store<A.User> r, A.User x) => r.Put(x);
 public string Alias(Store<Alias> r, A.User x) => r.Put(x);
 public string Default(Store<A.User> r) => r.Put(default);
 public string Null(Store<A.User> r) => r.Put(null);
 public string Reference(ReferenceStore<A.User> r, A.User x) => r.Put(x);
 public string Value(ValueStore<int> r) => r.Put(1);
 static void Main() { var w=new Witness(); var r=new Store<A.User>(); var u=new A.User(); System.Console.WriteLine(string.Join(" ", w.Number(new Store<int>()),w.Qualified(r,u),w.Alias(r,u),w.Default(r),w.Null(r),w.Reference(new ReferenceStore<A.User>(),u),w.Value(new ValueStore<int>()))); }
}
