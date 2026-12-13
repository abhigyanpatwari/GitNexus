class Rejected {
  private Store<int> store;
  public Rejected(Store<int> value) { store = value; }
  public string Zero(Store<int> r) => r.Zero();
  public string Escaped<@T>(Store<T> r) where @T : struct => r.Zero();
  public string Pair(Store<int> r) => r.Pair(1, 2);
  public string Infer(Store<int> r) => r.Infer(1);
  public string Select(Store<int> r) => r.Select(1);
  public string Extension(Store<int> r) => r.Ext();
  public string Field(Store<int> r) => r.Field();
  public string ThroughInvalid(Store<int> value) => value.Next.Zero();
  public string OwnField() => this.store.Zero();
}

class BadTaggedCalls {
  public string Reject(TaggedBox<Untagged> box, Untagged value) => box.Use(value);
}
