namespace Lookup {
    public class dynamic { }
    public class Claim { }
    public static class Decl {
        public static string Custom(dynamic value) => "custom";
        public static string CastShadow<@nint>(Receiver r) => r.Numbers((nint)1);
        public static string CastUnescaped<nint>(Receiver r) => r.Numbers((nint)1);
        public static string ClaimedDynamic() => Custom(1);
        public static string ShadowStruct<Claim>(Claim v) where Claim : struct => Receiver.Reference(v);
        public static string ShadowEnum<Choice>() => Receiver.Structure(Choice.First);
    }
}
