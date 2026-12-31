class OrderListener {
  @KafkaListener(topics = "order.paid", properties = {"max.poll.records=1"})
  void on(String event) {}
}
