class OrderListener {
  @RabbitListener(queues = {"${app.queue}", "order.placed", "#{@queues.refunds}", "orders-${app.region}"})
  void on(String event) {}
}
