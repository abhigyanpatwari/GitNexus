import acme.auth.AuthServiceGrpc;

public class Helpers {
    static class LocalFactory implements AutoCloseable {
        Object newFutureStub(Object channel) { return channel; }
        Object newBlockingV2Stub(Object channel) { return channel; }
        public void close() {}
    }

    static class FactoryError extends RuntimeException {
        Object newFutureStub(Object channel) { return channel; }
    }

    void fields(Object channel, LocalFactory[] factories) {
        for (LocalFactory LoopGrpc : factories) LoopGrpc.newFutureStub(channel);
        FieldGrpc.newBlockingV2Stub(channel);
        try (LocalFactory ResourceGrpc = new LocalFactory()) {
            ResourceGrpc.newFutureStub(channel);
        } catch (FactoryError BrokenGrpc) {
            BrokenGrpc.newFutureStub(channel);
        }
    }

    private LocalFactory FieldGrpc;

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
