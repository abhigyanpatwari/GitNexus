using System.Collections.Generic;
class Client {
    public void Take(List<int> values) {}
    public void Take(object value) {}
    public void Only(List<int> values) {}
    public void Only(List<string> values) {}
}
class Calls {
    public void Qualified(Client c, System.Object value) => c.Take(value);
    public void Global(Client c, global::System.Object value) => c.Take(value);
    public void Bare(Client c, object value) => c.Take(value);
    public void Valid(Client c, List<int> value) => c.Take(value);
    public void Invalid(Client c, System.Object value) => c.Only(value);
    public void Reject(Client c, global::System.Object value) => c.Only(value);
    public void Exact(Client c, List<int> value) => c.Only(value);
}
