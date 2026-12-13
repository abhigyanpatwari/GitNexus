using Model;
using static StaticImports.Yes;

public class StaticCalls {
    public string StaticCall(Ticket x) => x.Visible();
    public string StaticOrdinary(Ticket x) => Ordinary(x);
}

public class LocalCalls {
    public string Visible(Ticket x) => "local";
    public string LocalOrdinary(Ticket x) => Visible(x);
}

namespace Together {
    using Imported;
    using static StaticImports.Yes;
    public class MixedCalls {
        public string Alongside(Ticket x) => x.Choice(1);
        public string StaticChoice(Ticket x) => x.Choice("x");
    }
}
