public class Target {
    public void Pick(int? value) {}
    public void Pick(long value) {}
    public void Widen(long? value) {}
    public void Widen(object value) {}
    public void Box(object value) {}
    public void Reject(int value) {}
    public void Narrow(byte? value) {}
    public void Use(int plain, int? maybe, long wide) {
        Pick(plain);
        Pick(maybe);
        Pick(wide);
        Widen(maybe);
        Box(maybe);
        Reject(maybe);
        Narrow(maybe);
    }

    public void FromLocal() {
        int /* declared */ ? local = 1;
        this.Pick(local);
    }
}

public static class NativeConversions {
    public static int Signed(this Target t, long? value) => 1;
    public static int Signed(this Target t, object value) => 2;
    public static int Unsigned(this Target t, ulong? value) => 3;
    public static int Unsigned(this Target t, object value) => 4;
    public static int Unwrap(this Target t, long value) => 5;

    public static int LiftSigned(Target t, nint? v) => t.Signed(v);
    public static int LiftUnsigned(Target t, nuint? v) => t.Unsigned(v);
    public static int LiftCast(Target t, nint v) => t.Signed((nint?)v);
    public static int BoxUnsigned(Target t, nuint? v) => t.Signed(v);
    public static int RejectUnwrap(Target t, nint? v) => t.Unwrap(v);
    public static void InstanceSigned(Target t, nint? v) => t.Widen(v);
    public static void InstanceUnsigned(Target t, nuint? v) => t.Widen(v);
    public static int FromLocal(Target t) {
        nint? local = 42;
        return t.Signed(local);
    }
}

namespace Api {
    public struct nint {}
    public class Custom {
        public int Read(nint? value) => 1;
        public int Read(object value) => 2;
        public int Only(nint? value) => 3;
    }
}

public class NativeCaller {
    public int SignedInput(Api.Custom r, nint? v) => r.Read(v);
    public int UnsignedInput(Api.Custom r, nuint? v) => r.Read(v);
    public int Rejected(Api.Custom r, nint? v) => r.Only(v);
}
