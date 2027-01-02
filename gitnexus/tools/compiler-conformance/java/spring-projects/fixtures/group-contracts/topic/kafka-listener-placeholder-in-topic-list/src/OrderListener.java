class OrderListener {
  @KafkaListener(topics = {"${app.topic}", "order\u002eplaced", "\u0024{app.hidden}", "\u0023{@topics.hidden}", "#{@topics.refunds}", "orders-${app.region}"})
  void on(String event) {}
}
