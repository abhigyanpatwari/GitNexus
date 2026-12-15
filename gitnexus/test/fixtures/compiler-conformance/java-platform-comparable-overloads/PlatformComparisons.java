class PlatformComparisons {
    static int text(Object value) { return 1; }
    static int text(Comparable<String> value) { return 2; }
    static int number(Object value) { return 3; }
    static int number(Comparable<Integer> value) { return 4; }
    static int choose(java.io.Serializable value) { return 5; }
    static int choose(Comparable<String> value) { return 6; }

    int fromString() { return text("text"); }
    int fromInteger(Integer value) { return number(value); }
    int fromPrimitive() { return number(1); }
    int mismatchedArgument() { return number("text"); }
    int ambiguous() { return choose("text"); }
}
