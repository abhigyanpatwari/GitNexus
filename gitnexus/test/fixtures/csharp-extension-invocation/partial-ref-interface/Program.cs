public interface IMarker { }
public ref partial struct Buffer : IMarker { }
public ref partial struct Buffer { }
public static class Extensions
{
    public static void Mark(this IMarker x) { }
    public static void Keep(this Buffer x) { }
}
public static class Calls
{
    public static void ViaInterface(Buffer value) => value.Mark();
    public static void ViaIdentity(Buffer value) => value.Keep();
}
