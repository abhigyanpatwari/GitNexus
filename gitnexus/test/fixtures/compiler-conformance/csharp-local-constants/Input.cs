public class Constants
{
    public int Pick(int value) => 1;
    public int Pick(string value) => 2;
    public int Num(long value) => 1;
    public int Num(int value) => 2;
    public int Narrow(byte value) => 1;
    public int Narrow(object value) => 2;
    public int Only(byte value) => 1;
    public int Unsigned(ulong value) => 1;
    public int Unsigned(object value) => 2;

    public int Identity() { const int n = 1; return Pick(n); }
    public int Int() { const int n = 1; return Num(n); }
    public int Long() { const long n = 1; return Num(n); }
    public int Small() { const int n = 255; return Narrow(n); }
    public int Large() { const int n = 256; return Narrow(n); }
    public int Sum() { const int n = 1 + 2; return Narrow(n); }
    public int Member() { const int n = 1; return this.Narrow(n); }
    public int Fits() { const int n = 1; return Only(n); }
    public int Overflow() { const int n = 256; return Only(n); }
    public int Positive() { const long n = 1; return Unsigned(n); }
    public int Negative() { const long n = -1; return Unsigned(n); }
}
