namespace Lookup {
    public class dynamic { }
    public class Claim { }
    public static class Decl {
        public static string Custom(dynamic value) => "custom";
        public static string ClaimedDynamic(dynamic value) => Custom(value);
        public static string Nominal(Claim v) => Receiver.Reference(v);
    }
}
