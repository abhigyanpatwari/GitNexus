using System;
using static Lib.Shelf;
namespace Lib {
    public static class Shelf {
        public class Views {
            public Views(int v, Span<int> values) {}
            public Views(int v, ReadOnlySpan<int> values) {}
            public Views(Span<int> xs, int count) {}
            public Views(Span<int> xs, Span<int> ys) {}
        }
    }
}
public class Use {
    public Views First() => new Views(stackalloc int[1], 1);
    public Views Last() => new Views(1, stackalloc int[2]);
    public Views Named() => new Views(values: stackalloc int[3], v: 1);
    public Views Named2() => new Views(v: 1, values: stackalloc int[3]);
    public Views Both() => new Views(stackalloc int[1], stackalloc int[2]);
    public Views Wrong() => new Views(1, stackalloc byte[1]);
}
