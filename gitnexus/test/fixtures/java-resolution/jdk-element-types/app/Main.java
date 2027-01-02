package app;

import java.util.*;
import java.util.concurrent.*;

class Main {
  void pick(Set<String> keys) {}
  void pick(SortedSet<String> keys) {}
  void pick(NavigableSet<String> keys) {}
  void pick(Object value) {}
  void pick(User[] users) {}
  void pick(User user) {}
  void pick(Others others) {}
  void mixed(Collection<String> keys) {}
  void mixed(NavigableSet<String> keys) {}

  void skipList(ConcurrentSkipListMap<String, User> map) { pick(map.keySet()); }
  void navigable(ConcurrentNavigableMap<String, User> map) { pick(map.keySet()); }
  void concurrent(ConcurrentHashMap<String, User> map) { pick(map.keySet()); }
  void concurrentMap(ConcurrentMap<String, User> map) { pick(map.keySet()); }
  void tree(TreeMap<String, User> map) { pick(map.keySet()); }
  void hash(HashMap<String, User> map) { pick(map.keySet()); }
  void collection(ConcurrentHashMap<String, User> map) { mixed(map.keySet()); }
  void key(ConcurrentHashMap<User, String> map) { map.keySet().iterator().next().save(); }
  void firstKey(ConcurrentSkipListMap<User, String> map) { map.keySet().first().save(); }

  void arrayBound(List<? extends User[]> list) { pick(list.get(0)); }
  void arrayArgument(List<User[]> list) { pick(list.get(0)); }
  void bound(List<? extends User> list) { pick(list.get(0)); }

  void patternComment(Object value) { if (value instanceof app./* c */Others list) pick(list); }
  void patternLine(Object value) {
    if (value instanceof app. // c
        Others list) pick(list);
  }
  void patternGeneric(Collection<User> value) { if (value instanceof List</* c */User> list) list.get(0).save(); }
  void patternName(Object value) { switch (value) { case Others /* c */ list -> pick(list); default -> {} } }
  void parameterComment(List</* c */User> list) { list.get(0).save(); }
  void localComment() { List<app./* c */User> list = null; list.get(0).save(); }
  void castComment(Object value) { pick((app./* c */User) value); }
  void newComment() { pick(new app./* c */User()); }
}
