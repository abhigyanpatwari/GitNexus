namespace Models { public class User {} public class Other {} }
namespace Data {
  public class Box<T> {
    public string Pick(T value) => "T";
    public string Inspect(in T value) => "in T";
    public string Ordinary(Models.User value) => "User";
  }
}
