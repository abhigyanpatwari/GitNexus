class T { static void run() {} }
class Base { static void run() {} }
class Use {
  static <T extends Base> void scoped() { T.run(); }
  static void plain() { T.run(); }
}
