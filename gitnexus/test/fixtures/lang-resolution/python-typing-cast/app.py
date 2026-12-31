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


from typing import Optional, cast as narrow


def alias_cast(value: object):
    r = narrow(Repo, value)
    return r.save()


def forward_ref_cast(value: object):
    r = cast("Repo", value)
    return r.save()


def optional_cast(value: object):
    r = cast(Optional[Repo], value)
    return r.save()


def global_cast(value: object):
    global cast
    r = cast(Repo, value)
    return r.save()


def union_cast(value: object):
    r = cast(Repo | None, value)
    return r.save()


def commented_cast(value: object):
    r = cast(
        # expected type
        Repo,
        value,
    )
    return r.save()


def walrus_cast(value: object):
    if r := cast(Repo, value):
        return r.save()
