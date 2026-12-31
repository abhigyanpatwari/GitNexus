from typing import Generic, TypeVar

from servers import AsyncServer, SyncServer

T = TypeVar("T")
U = TypeVar("U")


class Union(Generic[T, U]):
    def enrich(self) -> int:
        return 5


def local_generic_named_union(pair: Union[AsyncServer, SyncServer]) -> int:
    return pair.enrich()
