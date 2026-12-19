using Classes;
using Callbacks;

namespace Classes { public class Part {} }
namespace Callbacks { public delegate void Part(); }
public class Box {}
public static class Parts {
    public static int Place(this Box x, Classes.Part p) => 1;
    public static int Invoke(this Box x, Callbacks.Part p) => 2;
}
public class AmbiguousCalls {
    public int Ambiguous(Box x, Part p) => x.Place(p);
    public int KnownClass(Box x, Classes.Part p) => x.Place(p);
    public int KnownDelegate(Box x, Callbacks.Part p) => x.Invoke(p);
}
