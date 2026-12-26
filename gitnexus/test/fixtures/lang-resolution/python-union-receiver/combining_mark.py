from __future__ import annotations

from servers import ServerBase, SyncServer


def param_combining_mark(x: Café | SyncServer): return x.enrich()


class Café(ServerBase):
    pass
