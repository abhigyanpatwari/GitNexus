package app;

import java.util.*;
import java.util.concurrent.*;

class Lists {
  private List<User> users;
  private static final Map<String, User> BY_NAME = new HashMap<>();

  void parameter(List<User> list) { list.get(0).save(); }
  void local() { List<User> list = new ArrayList<>(); list.get(0).save(); }
  void varLocal() { var list = new ArrayList<User>(); list.get(0).save(); }
  void field() { users.get(0).save(); }
  void thisField() { this.users.get(0).save(); }
  void parentheses(List<User> list) { ((list).get(0)).save(); }
  void deque(Deque<User> queue) { queue.peekFirst().save(); }
  void blocking(BlockingQueue<User> queue) throws Exception { queue.take().save(); }
  void sorted(TreeSet<User> set) { set.first().save(); }
  void mapValue(Map<String, User> map) { map.get("a").save(); }
  void mapField() { BY_NAME.get("a").save(); }
  void mapDefault(Map<String, User> map) { map.getOrDefault("a", null).save(); }
  void mapKey(Map<User, Other> map) { map.keySet().iterator().next().save(); }
  void mapValues(Map<Other, User> map) { map.values().iterator().next().save(); }
  void optional(Optional<User> found) { found.get().save(); }
  void orElseThrow(Optional<User> found) { found.orElseThrow().save(); }
  void orElseThrowWith(Optional<User> found) { found.orElseThrow(() -> new RuntimeException()).save(); }
  void orElse(Optional<User> found) { found.orElse(null).save(); }
  void iterator(List<User> list) { list.iterator().next().save(); }
  void iteratorParameter(Iterator<User> users) { while (users.hasNext()) users.next().save(); }
  void nested(Map<String, List<User>> map) { map.get("a").get(0).save(); }
  void nestedElement(List<Map<Other, Optional<User>>> list) { list.get(0).get(null).get().save(); }
  void chained(List<User> list) { list.get(0).address().save(); }
  void repeated(List<User> list, List<Other> others) { list.get(0).save(); others.get(0).save(); list.get(1).save(); }
  void producer() { load().get(0).save(); }
  void producerOn(Lists other) { other.load().get(0).save(); }
  List<User> load() { return users; }
  void upperBound(List<? extends User> list) { list.get(0).save(); }
  void qualified(java.util.List<User> list) { list.get(0).save(); }
  void insideLambda(List<User> list) { Runnable run = () -> list.get(0).save(); }
  void varElement(List<User> list) { var user = list.get(0); user.save(); }
  void varMapValue(Map<String, User> map) { var user = map.get("a"); user.save(); }
  void varOptional(Optional<User> found) { var user = found.orElseThrow(); user.save(); }
  void varReassigned(List<User> list, User next) { var user = list.get(0); user = next; user.save(); }
  void varBlocks(List<User> list, List<Other> others) { { var item = list.get(0); item.save(); } { var item = others.get(0); item.save(); } }
  void typed(List<User> list) { User user = list.get(0); user.save(); }
  void forEach(List<User> list) { for (var user : list) user.save(); }
}
