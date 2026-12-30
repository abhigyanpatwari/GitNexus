namespace App {
  using Data;
  using Models;
  class Calls {
    private Box<Other> repo = new();
    public string Field(User x) => this.repo.Pick(x);
    public string Local(User x) { Box<Other> r = repo; return r.Pick(x); }
    public string Parameter(Box<Other> r, User x) => r.Pick(x);
    public string Qualified(Data.Box<Other> r, User x) => r.Pick(x);
    public string Shadow(Box<User> repo, User x) => this.repo.Pick(x);
    public string OtherIn(Box<Other> r, User x) => r.Inspect(in x);
    public string WrongMode(Box<User> r, User x) => r.Inspect(out x);
    public string InvalidStorage(Box<User> r) => r.Inspect(in new User());
  }
}
namespace Outside {
  class Missing {
    public string NoImport(Models.User x) { Box<Models.User> r = null; return r.Ordinary(x); }
  }
}
