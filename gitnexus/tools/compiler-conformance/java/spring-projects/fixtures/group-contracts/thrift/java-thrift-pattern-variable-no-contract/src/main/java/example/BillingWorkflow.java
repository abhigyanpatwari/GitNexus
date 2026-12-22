package example;

class BillingWorkflow {
  private OrderService.Client orderClient;

  void instanceofShadow(Object o) {
    if (o instanceof Local orderClient) {
      orderClient.who();
    }
    orderClient.PlaceOrder(null);
  }

  void guardShadow(Object o) {
    if (!(o instanceof Local orderClient)) {
      return;
    }
    orderClient.who();
  }

  void negatedWithoutJump(Object o) {
    if (!(o instanceof Local orderClient)) {
      orderClient.PlaceOrder(null);
    }
  }

  void switchShadow(Object o) {
    switch (o) {
      case Local orderClient -> orderClient.who();
      default -> orderClient.PlaceOrder(null);
    }
  }
}
