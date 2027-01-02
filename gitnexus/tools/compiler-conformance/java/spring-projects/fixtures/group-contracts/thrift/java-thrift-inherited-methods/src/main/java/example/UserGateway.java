package example;

class UserGateway {
  private UserService.Client client;

  String health() {
    return client.ping();
  }
}
