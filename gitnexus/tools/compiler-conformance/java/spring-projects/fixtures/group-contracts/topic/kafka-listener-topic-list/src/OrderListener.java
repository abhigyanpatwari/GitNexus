class OrderListener {
  @KafkaListener(topics = {"order.placed", "order.paid"}, groupId = "billing")
  void on(String event) {}
}
