import typing
import typing as t
from typing import cast


class Repo:
    def save(self):
        return "repo"


class Other:
    def save(self):
        return "other"

    def run(self):
        return "run"


def named_cast(value: object):
    r = cast(Repo, value)
    return r.save()


def module_cast(value: object):
    r = typing.cast(Repo, value)
    return r.save()


def aliased_module_cast(value: object):
    r = t.cast(Repo, value)
    return r.save()


def rebound_after_cast(value: object):
    r = cast(Repo, value)
    r = Other()
    return r.run()

