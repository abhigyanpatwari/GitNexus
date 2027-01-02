public class AuthClient {
    private final AuthServiceGrpc.AuthServiceBlockingV2Stub stub;
    public AuthClient(ManagedChannel ch) {
        this.stub = AuthServiceGrpc.newBlockingV2Stub(ch);
    }
}
