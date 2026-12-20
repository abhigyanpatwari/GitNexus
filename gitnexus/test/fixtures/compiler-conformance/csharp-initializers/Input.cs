public interface IMarker {}
public class Implicit : IMarker {
    public Implicit() : base() {}
}
public class Super {
    public Super(int value) {}
}
public class Direct : Super, IMarker {
    public Direct() : base(1) {}
}
public partial class Split : IMarker {
    public Split() : base(2) {}
}
