class NotFound extends Exception {}

class Expired extends RuntimeException {}

class Resource implements AutoCloseable {
    public void close() {}
}

class Version implements Comparable<Version> {
    public int compareTo(Version other) { return 0; }
}

class Other {}

class Handler {
    static int handle(NotFound value) { return 0; }
    static int handle(Expired value) { return 1; }
    static int handle(Resource value) { return 2; }
    static int handle(Version value) { return 3; }
    static int handle(Other value) { return 4; }
    static int report(Exception value) { return 5; }
    static int report(Other value) { return 6; }
    static int use(AutoCloseable value) { return 7; }
    static int use(Other value) { return 8; }
    static int order(Comparable<Version> value) { return 9; }
    static int order(Other value) { return 10; }
}

class Handlers {
    int checked() { return Handler.handle(new NotFound()); }
    int unchecked() { return Handler.handle(new Expired()); }
    int closeable() { return Handler.handle(new Resource()); }
    int comparable() { return Handler.handle(new Version()); }
    int widened() { return Handler.report(new Expired()); }
    int widenedCloseable() { return Handler.use(new Resource()); }
    int widenedComparable() { return Handler.order(new Version()); }
    int caught() {
        try {
            throw new NotFound();
        } catch (NotFound e) {
            return Handler.handle(e);
        }
    }
}
