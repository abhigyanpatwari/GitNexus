struct Reader {
    int read() { return 1; }
    int read() const { return 2; }
};
int mutableRead(Reader& x) { return x.read(); }
int constRead(const Reader& x) { return x.read(); }
