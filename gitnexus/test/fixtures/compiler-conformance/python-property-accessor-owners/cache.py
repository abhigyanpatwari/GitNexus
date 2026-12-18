def read_value():
    return 42


def release_value():
    pass


class Cache:
    @property
    def item(self):
        return read_value()

    @item.deleter
    def item(self):
        release_value()


class VariadicCache:
    @property
    def item(self, *args):
        return read_value()

    @item.deleter
    def item(self, fallback=None, *args):
        release_value()


class UnicodeCache:
    @property
    def café(self):
        return read_value()

    @café.deleter
    def café(self):
        release_value()
