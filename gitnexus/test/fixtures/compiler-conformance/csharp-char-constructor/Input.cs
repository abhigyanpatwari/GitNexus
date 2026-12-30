public class Only {
    public Only(char value) { }
}

public class Either {
    public Either(char value) { }
    public Either(object value) { }
}

public class Calls {
    public Only Implicit() => new Only(65);
    public Only Explicit() => new Only((char)65);
    public Either Letter() => new Either('A');
    public Either Number() => new Either(65);
    public Either Cast() => new Either((char)65);
    public Either Variable(int number) => new Either(number);
}
