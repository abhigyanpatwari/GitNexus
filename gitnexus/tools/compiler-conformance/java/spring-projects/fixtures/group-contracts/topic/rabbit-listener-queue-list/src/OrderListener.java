class OrderListener {
  @RabbitListener(queues = {"order.placed", "order.paid"})
  void on(String event) {}
}
