from resources import Decoy


def make_next(iterator):
    return Decoy()


globals()["next"] = make_next
