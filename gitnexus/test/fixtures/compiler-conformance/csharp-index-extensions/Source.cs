class Plain {
    public int Marker = 1;
    public int Touch() => 5;
}
static class Extra {
    public static int Touch(this Plain x, string text) => text.Length;
    public static int Marker(this Plain x, string text) => text.Length;
}
class Use {
    int Field(Plain[] xs) => xs[0].Marker("abc");
    int Method(Plain[] xs) => xs[0].Touch("abc");
}
