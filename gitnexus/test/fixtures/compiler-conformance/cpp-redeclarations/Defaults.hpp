void pick(int, int = 0);
void external(int, int = 0);
void value(int);
void pointer(int*);
void pointer(const int*);
namespace api {
struct Tag {};
void route(Tag);
void match(Tag, int = 1);
}
