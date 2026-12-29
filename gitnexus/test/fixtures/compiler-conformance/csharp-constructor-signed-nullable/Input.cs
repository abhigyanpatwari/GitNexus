public class Narrow {
    public Narrow(short x) {}
    public Narrow(byte? x) {}
}
public class Number {
    public Number(int x) {}
    public Number(ushort? x) {}
}
public class Native {
    public Native(nint x) {}
    public Native(uint x) {}
}
public class Wide {
    public Wide(long x) {}
    public Wide(uint? x) {}
}
public class Standard {
    public Standard(short x) {}
    public Standard(byte x) {}
}
public class Calls {
    public Narrow Constant() => new Narrow(1);
    public Narrow Byte(byte x) => new Narrow(x);
    public Narrow Nullable(byte? x) => new Narrow(x);
    public Number Int() => new Number(1);
    public Native Platform() => new Native(1);
    public Wide Long() => new Wide(1);
    public Standard Identity() => new Standard(1);
}
