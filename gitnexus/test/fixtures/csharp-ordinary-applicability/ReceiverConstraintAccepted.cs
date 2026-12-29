class Accepted {
  private Store<object> store;
  public Accepted(Store<object> value) { store = value; }
  public string Zero(Store<object> r) => r.Zero();
  public string Escaped<@T>(Store<T> r) where @T : class => r.Zero();
  public string Pair(Store<object> r) => r.Pair(1, 2);
  public string Infer(Store<object> r) => r.Infer(1);
  public string Select(Store<object> r) => r.Select(1);
  public string Extension(Store<object> r) => r.Ext();
  public string Field(Store<object> r) => r.Field();
  public string OwnField() => this.store.Zero();
}
class Entry {
  static void Main() {
    var r = new Store<object>();
    var c = new Accepted(r);
    System.Console.WriteLine(string.Join(" ", c.Zero(r), c.Pair(r), c.Infer(r),
      c.Select(r), c.Extension(r), c.Field(r), c.OwnField()));
  }
}

class TaggedCalls {
  public string Accept(TaggedBox<Tagged> box, Tagged value) => box.Use(value);
}
