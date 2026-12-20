import builtins as containers
import shadow
import shadow as model
import typing as t
from shadow import Box, User


def custom(xs: Box[User]):
    return xs["ok"].save()


def custom_alias(xs: model.Box[User]):
    return xs["ok"].save()


def qualified(xs: shadow.list[User]):
    return xs[0].save()


def alias(xs: model.list[User]):
    return xs[0].save()


def standard(xs: containers.list[User]):
    return xs[0].save()


def annotated(xs: t.List[User]):
    return xs[0].save()
