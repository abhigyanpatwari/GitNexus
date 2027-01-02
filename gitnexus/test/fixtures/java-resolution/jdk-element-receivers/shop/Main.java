package shop;

import app.*;
import java.util.*;
import java.util.function.*;

interface Handler<E> { void handle(E event); }
class UserHandler implements Handler<User> { public void handle(User event) {} }
class OtherHandler implements Handler<Other> { public void handle(Other event) {} }

class Main {
  void manyWildcards(List<User> list) { list.get(0).save(); }
  void genericElement(List<Handler<User>> handlers, User user) { handlers.get(0).handle(user); }
  void overloaded(List<User> list, List<Other> others) { pick(list.get(0)); pick(others.get(0)); }
  void pick(User user) {}
  void pick(Other other) {}
}
