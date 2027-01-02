public class AuthClient {
    private final AuthServiceGrpc.AuthServiceFutureStub stub;
    public AuthClient(ManagedChannel ch) {
        this.stub = AuthServiceGrpc.newFutureStub(ch);
    }
}
