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
