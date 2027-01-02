public class AuthClient {
    private final AuthServiceGrpc.AuthServiceStub stub;
    public AuthClient(ManagedChannel ch) {
        this.stub = AuthServiceGrpc.newStub(ch);
    }
}
