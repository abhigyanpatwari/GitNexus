public class Item { public int Hit() => 1; }
public class Calls {
    public Calls(params Item[] first) { first[0].Hit(); }
    public int Run(params Item[] second) => second[0].Hit();
    public int Nested() {
        int Local(params Item[] third) => third[0].Hit();
        return Local();
    }
}
