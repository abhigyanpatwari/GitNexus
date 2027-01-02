package example;

class UserHandler implements UserService.Iface {
  public String getUser(long id) {
    return "user";
  }

  public String ping() {
    return "pong";
  }
}
