using System.Collections.Generic;
class Sink {
    public Sink(IList<object> values) {}
    public Sink(ICollection<object> values, bool b) {}
    public Sink(object value) {}
    public Sink(object value, bool b) {}
}
class App {
    public void Array(string[] values) { new Sink(values); new Sink(values, true); }
    public void Invariant(List<string> values) { new Sink(values); new Sink(values, true); }
    public void Value(int[] values) { new Sink(values); new Sink(values, true); }
}
