package example;

import example.thrift.OrderRpcClient;

class BillingWorkflow {
  @OrderThriftClient
  private IOrderServiceClient orderClient;

  @NonThriftClient
  private OrderClient negatedClient;

  @ThriftClient private IOrderServiceClient shadowedClient;
  @OrderRpcClient private IOrderServiceClient importedClient;
  @example.thrift.RpcClient(remote = "billing") private IOrderServiceClient qualifiedClient;
  @JsonRpcClient private IOrderServiceClient jsonClient;
  @RpcClient private IOrderServiceClient genericClient;
  @example.nonthrift.RpcClient private IOrderServiceClient otherProtocolClient;
  private LocalCache nestedClient;

  void submit(PlaceOrderRequest request) throws Exception {
    orderClient.PlaceOrder(request);
    negatedClient.PlaceOrder(request);
  }

  void submitThroughAnnotations(PlaceOrderRequest request) throws Exception {
    importedClient.PlaceOrder(request);
    qualifiedClient.PlaceOrder(request);
    jsonClient.PlaceOrder(request);
    genericClient.PlaceOrder(request);
    otherProtocolClient.PlaceOrder(request);
  }

  void withParameter(LocalCache shadowedClient, PlaceOrderRequest request) {
    shadowedClient.PlaceOrder(request);
  }

  void withLocals(PlaceOrderRequest request) {
    {
      LocalCache shadowedClient = new LocalCache();
      shadowedClient.PlaceOrder(request);
    }
    for (LocalCache shadowedClient = new LocalCache(); shadowedClient.ready(); ) {
      shadowedClient.PlaceOrder(request);
    }
    shadowedClient.toString();
  }

  void withExplicitThis(OtherService.Client orderClient) {
    this.orderClient.toString();
    orderClient.Ping();
  }

  void readCache() {
    nestedClient.toString();
  }

  enum Nested {
    ONLY;
    @ThriftClient private IOrderServiceClient nestedClient;
    void submit(PlaceOrderRequest request) { this.nestedClient.PlaceOrder(request); }
  }
}

enum TopLevel {
  ONLY;
  @ThriftClient private IOrderServiceClient topLevelClient;
  void submit(PlaceOrderRequest request) { topLevelClient.PlaceOrder(request); }
}
