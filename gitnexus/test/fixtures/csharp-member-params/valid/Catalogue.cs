#nullable enable
using System.Collections.Generic;
namespace Catalogue {
    public class T {}
    public static class Api {
        public static string Pick(List<T> value) => "catalogue";
        public static string Pick(object value) => "object";
    }
    public class Box<T> {}
    public static class Noise { public static void Any<T>() {} }
    public static class Local {
        public static string Constructed() => Api.Pick(new List<T>());
        public static string OpenMethod<T>() => Api.Pick(new List<T>());
        public static string Closed(List<T> value) => Api.Pick(value);
        public static string MethodShadow<T>(List<T> value) => Api.Pick(value);
        public static string ConstraintList<T>(List<T> value) where T : Catalogue.T => Api.Pick(value);
        public static string Qualified<T>(List<global::Catalogue.T> value) => Api.Pick(value);
    }
    public class Generic<T> {
        public string TypeShadow(List<T> value) => Api.Pick(value);
    }
}
