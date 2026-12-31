using System;
using System.Collections;
using Bag = System.Collections;

namespace Matrix {
    public class Element {}
    public static class CollectionExtensions {
        public static string Enumerate(this IEnumerable xs) => "enumerated";
        public static string Collect(this Bag.ICollection xs) => "collection";
        public static string View(this System.Collections.IList xs) => "list";
        public static string Pick(this IList xs) => "list";
        public static string Rank(this Array xs) => "array";
        public static string Accept(this int[] xs, IEnumerable other) => "accepted";
        public static string Select(this int[] xs) => "ints";
    }
    public static class OtherCollections {
        public static string Pick(this ICollection xs) => "collection";
        public static string Rank(this IList xs) => "list";
        public static string Select(this object xs) => "object";
    }
    public static class Sequences {
        public static string Pick(this IEnumerable xs) => "sequence";
        public static string Pick(this object xs) => "object";
    }
    public class CollectionCalls {
        public string Vector(string[] xs) => xs.Enumerate();
        public string Rectangular(int[,] xs) => xs.Collect();
        public string Explicit(string[] xs) => xs.View();
        public string BestList(string[] xs) => xs.Pick();
        public string BestArray(int[,] xs) => xs.Rank();
        public string Second(int[] xs, int[,] ys) => xs.Accept(ys);
        public string NamedElements(Element[] xs) => xs.Select();
        public string Integers(int[] xs) => xs.Select();
    }
}
namespace Local {
    public interface IEnumerable {}
    public static class LocalCollections {
        public static string Shadowed(this IEnumerable xs) => "local";
    }
    public class LocalCalls {
        public string Collision(string[] xs) => xs.Shadowed();
    }
}
