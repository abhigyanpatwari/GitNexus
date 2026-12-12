namespace A { public class User {} }
namespace B { public class User {} }
public class Store<T> { public string Put(T value) => "store"; }
public class ReferenceStore<T> where T:class { public string Put(T value) => "class"; }
public class ValueStore<T> where T:struct { public string Put(T value) => "struct"; }
