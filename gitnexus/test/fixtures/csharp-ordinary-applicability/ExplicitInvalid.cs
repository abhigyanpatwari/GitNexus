public class GenericCalls {
    public string Mark<T>(int value) where T : class => "mark";
    public string Plain(int value) => "plain";
    public string Constraint() => Mark<int>(1);
    public string Arity() => this.Mark<string, string>(1);
    public string NonGeneric(GenericCalls peer) => peer.Plain<string>(1);
}
