struct Item { int value; };
int read(const struct Item* entry) { return entry->value; }
int at(const struct Item* items, int i) { return read(&items[i]); }
int first(const struct Item** groups) { return read(groups[0]); }
