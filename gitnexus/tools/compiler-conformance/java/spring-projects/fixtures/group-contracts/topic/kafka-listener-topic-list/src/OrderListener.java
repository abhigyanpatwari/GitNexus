class OrderListener {
  @KafkaListener(topics = {"order\uu002eplaced", "order\u005c056paid", "orders\u0009east", "literal	east"}, groupId = "billing")
  void on(String event) {}
}
