namespace App {
  using Data;
  using Models;
  class Calls {
    private Box<User> repo = new();
    public string Field(User x) => this.repo.Pick(x);
    public string Local(User x) { Box<User> r = repo; return r.Pick(x); }
    public string Parameter(Box<User> r, User x) => r.Pick(x);
    public string Qualified(Data.Box<User> r, User x) => r.Pick(x);
    public string Shadow(Box<Other> repo, User x) => this.repo.Pick(x);
    public string Ordinary(Box<Other> r, User x) => r.Ordinary(x);
    public string OmittedIn(Box<User> r, User x) => r.Inspect(x);
    public string ExplicitIn(Box<User> r, User x) => r.Inspect(in x);
    public string ReadonlyIn(Box<User> r, in User x) => r.Inspect(in x);
    public string OpenIn<T>(Box<T> r, T x) => r.Inspect(in x);
    public string RefIn(Box<User> r, User x) => r.Inspect(ref x);
  }
}
