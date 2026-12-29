class Repo:
    def save(self):
        return "repo"


class Other:
    def save(self):
        return "other"

    def run(self):
        return "run"


def get_repos() -> list[Repo]:
    return [Repo()]


def list_target(repos: list[Repo]):
    return [r.save() for r in repos]


def set_target(repos: list[Repo]):
    return {r.save() for r in repos}


def generator_target(repos: list[Repo]):
    return list(r.save() for r in repos)


def call_target():
    return [r.save() for r in get_repos()]


def enumerate_target(repos: list[Repo]):
    return [r.save() for i, r in enumerate(repos)]


def items_target(by_name: dict[str, Repo]):
    return {name: r.save() for name, r in by_name.items()}


def values_target(by_name: dict[str, Repo]):
    return [r.save() for r in by_name.values()]


def nested_target(repos: list[Repo], others: list[Other]):
    return [o.run() for r in repos for o in others]


def shadowed_target(repos: list[Repo]):
    r = Other()
    saved = [r.save() for r in repos]
    r.run()
    return saved


def same_name_target(repos: list[Repo]):
    return [repos.save() for repos in repos]


def tuple_enumerate_target(repos: list[Repo]):
    return [r.save() for (i, r) in enumerate(repos)]


def tuple_items_target(by_name: dict[str, Repo]):
    return [r.save() for (name, r) in by_name.items()]


def enumerate_start_target(repos: list[Repo], start: int):
    return [r.save() for i, r in enumerate(repos, start)]
