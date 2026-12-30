import typing
from typing import Self


class Builder:
    def with_name(self, name: str) -> Self:
        return self

    def with_tag(self, tag: str) -> typing.Self:
        return self

    def with_note(self, note: str) -> "Self":
        return self

    @classmethod
    def create(cls) -> Self:
        return cls()

    def build(self) -> bool:
        return True


def not_a_method() -> Self:
    return None
