struct Item {
    int mark(int i) { return i; }
    int mark(double d) { return 2; }
};
struct Other { int mark(int i) { return 3; } };
int use(Item item) { return item.mark(2) + item.mark(3.5); }
int pointer(Item* item) { return item->mark(4); }
int other(Other item) { return item.mark(1); }
