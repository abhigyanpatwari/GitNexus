public partial class PartialHost {
    public string Nested() => Keep(Part());
    public string Explicit() => this.Part();
    public string Local() { string Part() => "local"; return Keep(Part()); }
}
