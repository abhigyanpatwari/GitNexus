int address(int*) { return 1; }
int address(...) { return 2; }
int literal() { return address(0); }
int pointer() { return address(nullptr); }
int nonzero() { return address(1); }
int character() { return address(char{}); }
