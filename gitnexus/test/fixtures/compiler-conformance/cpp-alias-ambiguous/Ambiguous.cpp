struct Family {
    static int choose(int);
    static int choose(long);
};
using Alias = Family;

int exact() { return Alias::choose(1L); }
int ambiguous() { return Alias::choose(1.5); }
