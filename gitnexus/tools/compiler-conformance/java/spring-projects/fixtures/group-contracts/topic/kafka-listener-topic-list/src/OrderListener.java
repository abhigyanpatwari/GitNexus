class OrderListener {
  @KafkaListener(topics = {"order\uu002eplaced", "order\u005c056paid"}, groupId = "billing")
  void on(String event) {}
}
