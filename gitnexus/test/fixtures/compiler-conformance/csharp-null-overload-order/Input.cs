public class App {
    public void Read(System.Exception value) {}
    public void Read(string value) {}
    public void First(object value) {}
    public void First(System.Exception value) {}
    public void Second(System.Exception value) {}
    public void Second(System.ArgumentException value) {}
    public void Third(object value) {}
    public void Third(string value) {}

    public void Use(App target) {
        target.Read(null);
        target.First(null);
        target.Second(null);
        target.Third(null);
    }
}
