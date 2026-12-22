package example;

class BillingWorkflow {
  private OrderService.Iface orderService;
  @ThriftClient private IOrderServiceClient orderClient;
  @NotificationThriftClient private INotificationClient notifications;
  @NonprofitThriftClient private INonprofitClient donations;
  @DisableOrderThriftClient private IOrderServiceClient disabledClient;

  void submit(PlaceOrderRequest request) throws Exception {
    orderService.PlaceOrder(request);
  }

  void send() throws Exception {
    notifications.Send();
    donations.Send();
    disabledClient.Send();
    orderService.getClass();
    orderClient.toString(/* inherited Object method */);
    orderClient.equals(null);
    orderClient.wait(1L, 0);
    donations.toString("verbose");
  }

  void iterate() {
    for (LocalConnection orderClient : orderClient.Items()) {
      orderClient.LocalClose();
    }
  }

  void openResources() {
    try (LocalConnection orderClient = connect(); LocalConnection next = orderClient.LocalNext()) {
      orderClient.LocalExchange();
    } catch (Exception failure) {
      orderClient.Recover();
    } finally {
      orderClient.AfterTry();
    }
  }

  void catchFailure() {
    try {
      connect();
    } catch (Exception orderClient) {
      orderClient.getMessage();
    }
    orderClient.AfterCatch();
  }

  void registerHandlers() {
    handlers.forEach(orderClient -> {
      orderClient.LocalReset();
      this.orderClient.LambdaRpc();
    });
    pairs.forEach((id, orderClient) -> orderClient.LocalPair());
  }

  void useLocalRecord() {
    record Audit(AuditService.Client orderClient) {
      void run() { this.orderClient.Inspect(); }
    }
    orderClient.AfterRecord();
  }
}
