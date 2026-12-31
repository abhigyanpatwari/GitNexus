using Alias = A.User;
class Wrong {
 public string Qualified(Store<B.User> r, A.User x) => r.Put(x);
 public string Alias(Store<Alias> r, B.User x) => r.Put(x);
 public string Name(Store<int> r) => r.Put(no: 1);
 public string Mode(Store<int> r, ref int x) => r.Put(ref x);
 public string Reference(ReferenceStore<int> r) => r.Put(1);
 public string Value(ValueStore<A.User> r, A.User x) => r.Put(x);
}
