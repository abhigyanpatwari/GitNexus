class Calls {
    int SameLine(Service s, int i, long n) => s.Pick(i) + s.Pick(n);
    int Text(Service s, string text) => s.Pick(text);
    int Instance(Service s, nint x) => s.Accept(x);
    int Extension(Service s) => s.Accept("x");
    int Unicode(Service s) => /* π 🌍 */ s.Pick(1);
}
