using System;
public class Buffer {
    public void Take(Span<int> values) {}
    public void View(ReadOnlySpan<int> values) {}
}
public class Calls {
    public void Invoke(Buffer buffer) {
        buffer.Take(null);
        buffer.View(null);
    }
}
