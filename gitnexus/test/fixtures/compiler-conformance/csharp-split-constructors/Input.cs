public partial class Split { static Split() { } }
public partial class Split { public Split() { } }
public partial class Other { public Other() { } }
public partial class Other { static Other() { } }
public class Calls {
    public Split First() => new Split();
    public Other Last() => new Other();
}
