def assigned_function():
    return "assigned"


class C:
    def empty():
        return "plain"

    @staticmethod
    def static_empty():
        return "static"

    @classmethod
    def class_empty():
        return "class"

    def variadic(*args):
        return args

    def defaulted(owner=None):
        return owner

    def keyword_only(*, k=1):
        return k

    assigned = assigned_function


class Child(C):
    def via_instance(self):
        return super().empty()

    @classmethod
    def via_class(cls):
        return super().empty()

    def via_static(self):
        return super().static_empty()

    def via_classmethod(self):
        return super().class_empty()


def instance_empty():
    return C().empty()


def class_empty():
    return C.empty()


def static_instance():
    return C().static_empty()


def static_class():
    return C.static_empty()


def classmethod_instance():
    return C().class_empty()


def classmethod_class():
    return C.class_empty()


def variadic_instance():
    return C().variadic()


def defaulted_instance():
    return C().defaulted()


def keyword_instance():
    return C().keyword_only()


def keyword_class():
    return C.keyword_only()


def assigned_instance():
    return C().assigned()


def assigned_class():
    return C.assigned()
