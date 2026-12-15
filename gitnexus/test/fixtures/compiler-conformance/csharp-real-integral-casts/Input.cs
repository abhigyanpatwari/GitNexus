using static Shelf;
public static class Shelf {
    public class Number {
        public Number(int v) { }
        public Number(float v) { }
        public Number(object v) { }
    }
}
class Use {
    public Number FromDouble(double x) => new Number((int)x);
    public Number FromFloat(float x) => new Number((int)x);
    public Number FromDecimal(decimal x) => new Number((int)x);
    public Number FromLiteral() => new Number((int)2.25d);
    public Number FromNegative() => new Number((int)-2.75f);
}
