enum Shade { Blue, Grey }
class Pick
{
    public Pick(Shade shade) { }
    public Pick(string text) { }
    public static Pick FromFloat(float x) => new Pick((Shade)x);
    public static Pick FromDouble(double x) => new Pick((Shade)x);
    public static Pick FromDecimal(decimal x) => new Pick((Shade)x);
}
