public class Helpers {
    void setup(ManagedChannel channel) {
        BillingGrpc.newFutureStub();
        ReportsGrpc.newBlockingV2Stub(channel, true);
        AuditGrpc.newFutureStubBuilder(channel);
    }
}
