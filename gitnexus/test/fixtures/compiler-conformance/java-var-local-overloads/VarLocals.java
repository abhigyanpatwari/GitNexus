class Base {}

class Derived extends Base {}

class Other {}

class Targets {
    static int pick(Base value) { return 0; }
    static int pick(Other value) { return 1; }
    static int pair(Base first, Base second) { return 0; }
    static int pair(Other first, Other second) { return 1; }
}

class VarLocals {
    int exact() { var value = new Base(); return Targets.pick(value); }
    int second() { var value = new Other(); return Targets.pick(value); }
    int widened() { var value = new Derived(); return Targets.pick(value); }
    int mixed() { var value = new Derived(); return Targets.pair(value, new Base()); }
    int both() { var first = new Other(); var last = new Other(); return Targets.pair(first, last); }
}
