namespace NullableCalls;
public static class Rejected {
    public static string ValueNull(Ticket t) => t.Value(null);
    public static string RefLike(Ticket t, Window value) => t.Box(value);
}
