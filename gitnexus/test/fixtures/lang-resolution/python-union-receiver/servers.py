class ServerBase:
    def enrich(self) -> int:
        return 1


class AsyncServer(ServerBase):
    def start(self) -> int:
        return 2


class SyncServer(ServerBase):
    def start(self) -> int:
        return 3


class Unrelated:
    def enrich(self) -> int:
        return 4
