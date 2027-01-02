// Two instances of a template are two classes. One can still derive from the other.
template <class T> struct Node {
  T value;
};
template <class T> struct Node<T *> : Node<T> {};
template <class T> struct Node<const T> : Node<T> {};
template <> struct Node<char> : Node<int> {};
struct Widget {};

void link(Node<int> *node);
void link(void *data);
void read(const Node<int> &node);
void read(...);

template <int N> struct Tag : Tag<N - 1> {};
template <> struct Tag<0> {};
void enter(int value, Tag<1> tag);
void enter(const char *text, Tag<0> tag);
void limit(Tag<1> tag);
void limit(...);

namespace geo {
template <class T> struct Shape {};
template <> struct Shape<char> : Shape<int> {};
template <> struct Shape<long> : private Shape<int> {};
void draw(Shape<int> *shape);
void draw(void *data);
void show(Shape<int> shape);
void show(...);
} // namespace geo

void samePointer(Node<int> *node) { link(node); }
void otherPointer(Node<double> *node) { link(node); }
void classPointer(Node<Widget> *node) { link(node); }
void derivedPointer(Node<char> *node) { link(node); }
void sameObject(Node<int> &node) { read(node); }
void otherObject(Node<double> &node) { read(node); }
void derivedObject(Node<char> &node) { read(node); }

void numberTag() { enter(1, Tag<2>{}); }
void textTag() { enter("text", Tag<2>{}); }
void exactTag() { enter(1, Tag<1>{}); }
void endOfTags() { limit(Tag<0>{}); }

void derivedShape(geo::Shape<char> *shape) { geo::draw(shape); }
void otherShape(geo::Shape<double> *shape) { geo::draw(shape); }
void sameShape(geo::Shape<int> *shape) { geo::draw(shape); }
void shapeObject(geo::Shape<int> shape) { geo::show(shape); }
void derivedShapeObject(geo::Shape<char> shape) { geo::show(shape); }
void otherShapeObject(geo::Shape<double> shape) { geo::show(shape); }

// Only a pointer to the class itself converts to a pointer to its base.
void relink(Node<int> **node);
void relink(...);
void rebind(Node<int> *&node);
void rebind(...);
void point(Node<int> *node);
void point(...);

void pointerToPointer(Node<char> **node) { relink(node); }
void referenceToPointer(Node<char> *node) { rebind(node); }
void samePointerReference(Node<int> *node) { rebind(node); }
void objectAsPointer(Node<char> &node) { point(node); }
void derivedAsPointer(Node<char> *node) { point(node); }
