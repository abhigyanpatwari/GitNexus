int choose(int x) { return 1; }
int choose(long x) { return 2; }
int choose(double x) { return 3; }
int promote(short x) { return choose(x); }
int narrow() { return choose(1L); }
int floating(float x) { return choose(x); }
int signedHex() { return choose(-0x3); }
