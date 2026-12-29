from shadow import User, list


def imported(xs: list[User]):
    return xs[0].save()
