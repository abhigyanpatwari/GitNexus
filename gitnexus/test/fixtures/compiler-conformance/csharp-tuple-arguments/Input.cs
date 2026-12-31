using static Factory;

public static class Factory
{
    public class BytePair
    {
        public BytePair(object value) {}
        public BytePair((byte, byte) value) {}
    }
    public class Only
    {
        public Only((byte, byte) value) {}
    }
}

public class Nested
{
    public Nested(((byte, byte), short) value) {}
    public Nested(object value) {}
}

public class Caller
{
    public BytePair Fits() => new BytePair((0, 255));
    public BytePair TooBig() => new BytePair((256, 2));
    public BytePair Variable(int x) => new BytePair((x, 2));
    public BytePair Stored((int, int) pair) => new BytePair(pair);
    public Only Valid() => new Only((1, 2));
    public Only Negative() => new Only((1, -1));
    public Nested Named() => new Nested((pair: (x: 1, y: 2), z: 3));
    public Nested Overflow() => new Nested(((1, 256), 3));
}
