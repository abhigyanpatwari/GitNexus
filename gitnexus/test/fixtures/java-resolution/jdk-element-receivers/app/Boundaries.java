package app;

import java.util.*;

class Boundaries<T> {
  private List<User> list;
  private User item;

  Boundaries() { List<Other> list = null; list.get(0).save(); }
  void raw(List list) { list.get(0).save(); }
  void unbounded(List<?> list) { list.get(0).save(); }
  void lowerBound(List<? super User> list) { list.get(0).save(); }
  void object(List<Object> list) { list.get(0).save(); }
  void typeParameter(List<T> list) { list.get(0).save(); }
  void varRaw(List list) { var user = list.get(0); user.save(); }
  void varUnbounded(Optional<?> found) { var user = found.get(); user.save(); }
  void container(List<List<User>> list) { list.get(0).save(); }
  void removeValue(List<User> list, User user) { list.remove(user).save(); }
  void size(List<User> list) { list.size().save(); }
  void mapKeyIsNotValue(Map<User, String> map) { map.get(null).save(); }
  void parameterShadowsField(List<Other> list) { list.get(0).save(); }
  void localShadowsField() { List<Other> list = null; list.get(0).save(); }
  void patternShadowsField(Object value) { if (value instanceof Others list) list.get(0).save(); }
  void patternAfter(Object value) { if (!(value instanceof Others list)) return; list.get(0).save(); }
  void switchPattern(Object value) { switch (value) { case Others list -> list.get(0).save(); default -> {} } }
  void patternElse(Object value) { if (value instanceof Others list) return; else list.get(0).save(); }
  void varShadowsField(List<Other> others) { var item = others.get(0); item.save(); }
  void fieldBeforeVar(List<Other> others) { item.save(); var item = others.get(0); }
}
