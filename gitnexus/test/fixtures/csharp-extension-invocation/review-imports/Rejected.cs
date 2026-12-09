using Model;
using static StaticImports.Yes;

public class Rejected {
    public string BareExtension(Ticket x) => Visible(x);
    public string Sibling(Ticket x) => x.Hidden();
}

namespace Together {
    using Imported;
    using static StaticImports.Yes;
    public class MixedRejected {
        public string Ambiguous(Ticket x) => x.Tie();
    }
}
