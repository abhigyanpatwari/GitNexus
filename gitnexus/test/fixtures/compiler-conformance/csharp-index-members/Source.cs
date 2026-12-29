class Parent { public int Touch(string value) => 1; }
class Child : Parent { public int Touch() => 2; }
static class Methods {
    public static int Missing(this Child x, string value) => 3;
}
class Example {
    int ParentMethod(Child[] xs) => xs[0].Touch("abc");
    int OwnMethod(Child[] xs) => xs[0].Touch();
    int Extension(Child[] xs) => xs[0].Missing("abc");
}
