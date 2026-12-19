enum Shade { Blue, Grey }
class Pick
{
    public Pick(Shade shade) { }
    public Pick(string text) { }
    public static Pick FromFloat(float x) => new Pick((Shade)x);
    public static Pick FromDouble(double x) => new Pick((Shade)x);
    public static Pick FromDecimal(decimal x) => new Pick((Shade)x);
    public static Pick FloatZero() => new Pick(0.0f);
    public static Pick DoubleZero() => new Pick(0.0d);
    public static Pick DecimalZero() => new Pick(0.0m);
    public static Pick NegativeZero() => new Pick(-0.0);
    public static Pick NonZero() => new Pick(1.0);
    public static Pick WithoutCast(decimal x) => new Pick(x);
}
