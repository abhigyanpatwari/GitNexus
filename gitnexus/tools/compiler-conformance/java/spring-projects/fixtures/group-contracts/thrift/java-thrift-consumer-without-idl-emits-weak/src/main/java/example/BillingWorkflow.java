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
}
