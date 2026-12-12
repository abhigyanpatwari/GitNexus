using System.Collections.Generic;
public class ObjectList {
  public ObjectList(IList<object> x) {}
  public ObjectList(object x) {}
}
public class Bucket {
  public Bucket(ICollection<object> x) {}
  public Bucket(object x) {}
}
public class Only {
  public Only(IList<object> x) {}
}
public class Calls {
  public Only ArrayTarget(string[] x) => new Only(x);
  public Only WrongElement(int[] x) => new Only(x);
  public Only WrongInterface(IList<string> x) => new Only(x);
  public ObjectList Covariant(string[] x) => new ObjectList(x);
  public ObjectList InvariantList(List<string> x) => new ObjectList(x);
  public ObjectList Match(IList<object> x) => new ObjectList(x);
  public ObjectList Numbers(int[] x) => new ObjectList(x);
  public ObjectList Nested(int[][] x) => new ObjectList(x);
  public ObjectList Invariant(IList<string> x) => new ObjectList(x);
  public Bucket CovariantCollection(string[] x) => new Bucket(x);
  public Bucket InvariantCollection(ICollection<string> x) => new Bucket(x);
}
