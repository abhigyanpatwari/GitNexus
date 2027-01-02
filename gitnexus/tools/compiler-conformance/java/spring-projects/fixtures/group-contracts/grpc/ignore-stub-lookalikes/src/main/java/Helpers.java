import acme.auth.AuthServiceGrpc;

public class Helpers {
    static class LocalFactory {
        Object newFutureStub(Object channel) { return channel; }
        Object newBlockingV2Stub(Object channel) { return channel; }
    }

    void connect(LocalFactory AuthServiceGrpc, Object channel) {
        AuthServiceGrpc.newFutureStub(channel);
        AuthServiceGrpc.newBlockingV2Stub(channel);
        new Runnable() {
            public void run() {
                AuthServiceGrpc.newFutureStub(channel);
            }
        }.run();
    }

    void local(Object channel) {
        LocalFactory AuthServiceGrpc = new LocalFactory();
        AuthServiceGrpc.newBlockingV2Stub(channel);
        AuthServiceGrpc.newFutureStub(channel);
    }

    void setup(ManagedChannel channel) {
        BillingGrpc.newFutureStub();
        ReportsGrpc.newBlockingV2Stub(channel, true);
        AuditGrpc.newFutureStubBuilder(channel);
    }
}
