#include <type_traits>

struct Dog {
  void run();
  void run() const;
};

namespace make {
template <class T> std::add_const_t<T> withConst(T value);
template <class T> std::remove_const_t<T> withoutConst(T value);
template <class T> std::decay_t<T> decayed();
} // namespace make

void plainPointer(Dog &dog) { make::withConst<Dog *>(&dog)->run(); }
void spacedPointer(const Dog &dog) {
  make::withoutConst<const Dog *const>(&dog)->run();
}
void attachedPointer(const Dog &dog) {
  make::withoutConst<const Dog*const>(&dog)->run();
}
void arrayPointer() { make::decayed<Dog[3]>()->run(); }
void constantArrayPointer() { make::decayed<const Dog[3]>()->run(); }
void arrayVariable() {
  auto dog = make::decayed<Dog[3]>();
  dog->run();
}
void removedReference() { make::decayed<Dog &>().run(); }
void removedConst() { make::decayed<const Dog &>().run(); }
void spacedArrayPointer() { make::decayed<Dog const[3]>()->run(); }
void arrayElement() {
  auto dogs = make::decayed<Dog[3]>();
  dogs[0].run();
}
void constantArrayElement() { make::decayed<Dog const[3]>()[0].run(); }
