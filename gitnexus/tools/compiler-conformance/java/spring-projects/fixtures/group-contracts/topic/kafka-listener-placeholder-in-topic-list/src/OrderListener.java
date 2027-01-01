class OrderListener {
  @KafkaListener(topics = {"${app.topic}", "order.placed", "#{@topics.refunds}", "orders-${app.region}"})
  void on(String event) {}
}
