class Session:
    def __init__(self):
        self.closed = False

    async def close(self):
        self.closed = True

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc_value, traceback):
        await self.close()

    def add_listener(self, listener):
        self.listener = listener


def open_session() -> Session:
    return Session()
