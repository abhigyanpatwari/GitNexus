using Outer.FileScoped;
using Outer.Nested;

namespace Model;
public interface IMarker { }
public class Box<T> { }
public class Ticket : IMarker {
    public string FromThis() => this.Mark();
}
public class NamespaceCalls {
    public string FileScope(Ticket x) => x.Mark();
    public string NestedScope(Ticket x) => x.NestedMark();
    public string GenericReceiver(Box<int> x) => x.Label();
    public string InterfaceReceiver(IMarker x) => x.Inspect();
}
