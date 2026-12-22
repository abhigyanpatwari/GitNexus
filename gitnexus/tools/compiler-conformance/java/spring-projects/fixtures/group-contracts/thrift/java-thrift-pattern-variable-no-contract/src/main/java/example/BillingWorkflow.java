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

  void conditionShadow(Object o) {
    if (o instanceof Local orderClient && orderClient.ready()) {
      orderClient.who();
    }
    while (o instanceof Local orderClient && orderClient.ready()) {
      orderClient.who();
    }
  }

  void guardConditionShadow(Object o) {
    if (!(o instanceof Local orderClient) || orderClient.ready()) {
      return;
    }
    orderClient.who();
  }

  void elseShadow(Object o) {
    if (!(o instanceof Local orderClient)) {
      orderClient.PlaceOrder(null);
    } else {
      orderClient.who();
    }
  }

  boolean expressionShadow(Object o) {
    return o instanceof Local orderClient ? orderClient.ready() : orderClient.PlaceOrder(null) != null;
  }

  void switchShadow(Object o) {
    switch (o) {
      case Local orderClient -> orderClient.who();
      default -> orderClient.PlaceOrder(null);
    }
  }
}
