from __future__ import annotations

import typing
from typing import Union

import servers

from servers import AsyncServer, SyncServer, Unrelated


class HttpServer:
    def __init__(self, server: AsyncServer | SyncServer) -> None:
        self._server = server

    def field_shared(self) -> int:
        return self._server.enrich()

    def field_overridden(self) -> int:
        return self._server.start()


class QualifiedHttpServer:
    def __init__(self, server: servers.AsyncServer | servers.SyncServer) -> None:
        self._server = server

    def field_qualified_arms(self) -> int:
        return self._server.enrich()


def param_shared(server: AsyncServer | SyncServer) -> int:
    return server.enrich()


def param_typing_union(server: Union[AsyncServer, SyncServer]) -> int:
    return server.enrich()


def param_qualified_typing_union(server: typing.Union[AsyncServer, SyncServer]) -> int:
    return server.enrich()


def param_qualified_arms(server: servers.AsyncServer | servers.SyncServer) -> int:
    return server.enrich()


def param_quoted_arms(server: "AsyncServer" | "SyncServer") -> int:
    return server.enrich()


def param_quoted_union(server: "AsyncServer | SyncServer") -> int:
    return server.enrich()


def param_nullable_union(server: AsyncServer | SyncServer | None) -> int:
    return server.enrich()


def param_overridden(server: AsyncServer | SyncServer) -> int:
    return server.start()


def param_different_owners(server: AsyncServer | Unrelated) -> int:
    return server.enrich()


def param_unknown_arm(server: AsyncServer | Missing) -> int:
    return server.enrich()


def container_of_union(items: list[AsyncServer | SyncServer]) -> int:
    return items.enrich()


def param_optional_union(server: typing.Optional[Union[AsyncServer, SyncServer]]) -> int:
    return server.enrich()
