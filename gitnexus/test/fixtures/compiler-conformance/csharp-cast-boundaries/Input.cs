using static Shelf;
public static class Shelf {
    public class Number {
        public Number(int a) { }
        public Number(long a) { }
        public Number(uint a) { }
    }
}
public class Use {
    public Number FromDecimal() => new Number((int)2147483647.99999999999999m);
    public Number ToZero() => new Number((int)0.9m);
    public Number FromFloat() => new Number((long)(-2.75f));
}
