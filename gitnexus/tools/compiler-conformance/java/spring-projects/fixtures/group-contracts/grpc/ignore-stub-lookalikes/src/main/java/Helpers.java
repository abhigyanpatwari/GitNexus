import acme.auth.AuthServiceGrpc;

public class Helpers {
    static class LocalFactory {
        Object newFutureStub(Object channel) { return channel; }
        Object newBlockingV2Stub(Object channel) { return channel; }
    }

    void connect(LocalFactory AuthServiceGrpc, Object channel) {
        AuthServiceGrpc.newFutureStub(channel);
        AuthServiceGrpc.newBlockingV2Stub(channel);
    }

    void setup(ManagedChannel channel) {
        BillingGrpc.newFutureStub();
        ReportsGrpc.newBlockingV2Stub(channel, true);
        AuditGrpc.newFutureStubBuilder(channel);
    }
}
