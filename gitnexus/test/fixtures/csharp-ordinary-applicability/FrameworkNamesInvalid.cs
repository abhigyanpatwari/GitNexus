public class Decoy { public object MissingMethod() => this; }
public static class MissingCalls {
    public static object Unknown() => MissingFactory.MissingMethod();
    public static object Known(Decoy receiver) => receiver.MissingMethod();
}
