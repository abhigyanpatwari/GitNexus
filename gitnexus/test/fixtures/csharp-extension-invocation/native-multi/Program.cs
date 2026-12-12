public class R {
  public string A(nint a, string b) => "inst";
  public string B(nint a) => "inst";
  public string C(nint a, int b) => "inst";
  public string D(nuint a, string b, bool c) => "inst";
  public string E(string s, nint a) => "inst";
}
public static class Ext {
  public static string A(this R r, int a, int b) => "ext";
  public static string B(this R r, int a) => "ext";
  public static string C(this R r, int a, int b) => "ext";
  public static string D(this R r, uint a, int b, int c) => "ext";
  public static string E(this R r, int s, int a) => "ext";
}
public static class Calls {
  public static string AExt(R x) => x.A(1, 2);
  public static string AInst(R x) => x.A(1, "s");
  public static string BInst(R x) => x.B(1);
  public static string CInst(R x) => x.C(1, 2);
  public static string CBad(R x) => x.C(1, "s");
  public static string DExt(R x) => x.D(1, 2, 3);
  public static string EExt(R x) => x.E(1, 2);
  public static string EInst(R x) => x.E("s", 2);
  public static string AArity(R x) => x.A(1, 2, 3);
}
