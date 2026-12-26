public partial class PartialHost {
    public static string NoInstance() => Part();
    public static string BadThis() => this.Part();
    public string Missing(int n) => Part(n);
}
