using Model;
namespace Outer.FileScoped;

public static class FileExtensions {
    public static string Mark(this Ticket x) => "file";
    public static string Label(this Box<int> x) => "int-box";
    public static string Inspect(this IMarker x) => "interface";
}
