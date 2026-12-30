from typing import List
from shadow import User


def ordinary(xs: list[User]):
    return xs[0].save()


def annotated(xs: List[User]):
    return xs[0].save()
