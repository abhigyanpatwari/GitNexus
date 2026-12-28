#include "Api.hpp"

struct Item {};
Item make();
Item& pick(Item&);
Item&& steal(Item&);
const Item view();
void bind(const Item&) {}
void bind(Item&&) {}
void value() { bind(make()); }
void lvalue(Item& item) { bind(pick(item)); }
void expiring(Item& item) { bind(steal(item)); }
void constant() { bind(view()); }

void from_header() { print(parse(1)); }
void from_header_text() { print(parse("1")); }
void nested() { print(parse(parse("1"))); }
void from_object(const Row& row) { print(row.price()); }
void through_pointer(const Row* row) { print(row->count()); }

struct Point {};
Point origin();
void draw(Point) {}
void draw(flat::Point, int = 0) {}
void draw(solid::Point, int = 0, int = 0) {}
void global_point() { draw(origin()); }
void flat_point() { draw(flat::origin()); }
void solid_point() { draw(solid::origin()); }
