struct Entry { int value; };
int readValue(const struct Entry *entry) { return entry->value; }
int transform(int value) { return value + 1; }
int use(const struct Entry *entry) { return transform(readValue(entry)); }
int call(int value) { return (transform)(value); }
