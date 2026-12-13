int measure(int value) { return value; }
int valid(void) { return measure(/* count */ 4); }
int missing(void) { return measure(); }
int extra(void) { return measure(1, 2); }
