package own;

import app.*;
import java.util.*;

class Main {
  void ownList(List<User> list) { list.get(0).save(); }
  void ownVar(List<User> list) { var item = list.get(0); item.save(); }
  void jdkList(java.util.List<User> list) { list.get(0).save(); }
}
