from typing import Union

from servers import AsyncServer, SyncServer


class Replacement:
    def __class_getitem__(cls, arms):
        return arms


def patch():
    global Union
    Union = Replacement


patch()


def global_rebound_union(x: Union[AsyncServer, SyncServer]): return x.enrich()
