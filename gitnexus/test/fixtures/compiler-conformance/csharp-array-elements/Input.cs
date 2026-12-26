class Box<T> {}
class Client {
    public void Require(Box<string>[] xs) {}
    public int Pick(Box<string>[] xs) => 1;
    public int Pick(object xs) => 2;
}
class Calls {
    public void Rejected(Client c, Box<int>[] xs) => c.Require(xs);
    public void Same(Client c, Box<string>[] xs) => c.Require(xs);
    public void Other(Client c, Box<int>[] xs) => c.Pick(xs);
    public void Qualified(Client c, Box<System.String>[] xs) => c.Pick(xs);
    public void Match(Client c, Box<string>[] xs) => c.Pick(xs);
}
