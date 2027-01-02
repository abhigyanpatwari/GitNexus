#include <tuple>

// The class before the last "::" can be a specialization with members of its own.
constexpr int two = 2;
constexpr int three = 3;
enum Level { low = 1, high = 2 };
enum class Color { red, blue };

template <int N> struct Number {
  static void run();
  struct In {
    static void run();
  };
};
template <> struct Number<2> {
  static void run();
  struct In {
    static void run();
  };
};

template <class T> struct Plain {
  struct In {
    static void run();
  };
};
template <> struct Plain<int> {
  struct In {
    static void run();
  };
};
template <> struct Plain<std::tuple<int>> {
  struct In {
    static void run();
  };
};

template <class... T> struct Pack {
  struct In {
    static void run();
  };
};
template <> struct Pack<int> {
  struct In {
    static void run();
  };
};

template <class T> concept Any = true;
template <Any T> struct Limited {
  struct In {
    static void run();
  };
};
template <> struct Limited<int> {
  struct In {
    static void run();
  };
};

template <Color C> struct Painter {
  struct In {
    static void run();
  };
};
template <> struct Painter<Color::red> {
  struct In {
    static void run();
  };
};

using Two = Number<2>;
using Named = Number<two>;
using Three = Number<three>;
using Int = Plain<int>;
using Char = Plain<char>;
using Tuple = Plain<std::tuple<int>>;
using OtherTuple = Plain<std::tuple<char>>;
using IntPack = Pack<int>;
using TwoPack = Pack<char, int>;
using LimitedInt = Limited<int>;
using Red = Painter<Color::red>;
using Blue = Painter<Color::blue>;
template <class T> using Template = Plain<T>;

void constant() { Number<two>::In::run(); }
void constantMember() { Number<two>::run(); }
void otherConstant() { Number<three>::In::run(); }
void otherConstantMember() { Number<three>::run(); }
void enumerator() { Number<high>::In::run(); }
void otherEnumerator() { Number<low>::In::run(); }

void alias() { Two::In::run(); }
void constantAlias() { Named::In::run(); }
void primaryAlias() { Three::In::run(); }
void typeAlias() { Int::In::run(); }
void otherTypeAlias() { Char::In::run(); }
void standardAlias() { Tuple::In::run(); }
void otherStandardAlias() { OtherTuple::In::run(); }
void packAlias() { IntPack::In::run(); }
void longPackAlias() { TwoPack::In::run(); }
void directPack() { Pack<int>::In::run(); }
void emptyPack() { Pack<>::In::run(); }
void limitedAlias() { LimitedInt::In::run(); }
void enumAlias() { Red::In::run(); }
void otherEnumAlias() { Blue::In::run(); }
void directEnum() { Painter<Color::red>::In::run(); }
void templateAlias() { Template<int>::In::run(); }
void otherTemplateAlias() { Template<char>::In::run(); }
