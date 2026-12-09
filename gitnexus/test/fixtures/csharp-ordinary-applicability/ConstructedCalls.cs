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
  }
}
