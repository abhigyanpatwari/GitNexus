rabbitTemplate.convertAndSend("order-exchange", "order.new", payload);
rabbitTemplate.convertAndSend("orders-${region}-#{zone}", "order.new", payload);
