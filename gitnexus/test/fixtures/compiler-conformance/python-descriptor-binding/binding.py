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


class Base:
    def plain(self):
        return "plain"

    def noself():
        return "noself"

    @classmethod
    def cm(cls):
        return "cm"

    @staticmethod
    def sm():
        return "sm"

    def __new__(cls):
        return object.__new__(cls)

    def __init_subclass__(cls, **options):
        return None


class Derived(Base):
    def inst_plain(self):
        return super().plain()

    def inst_noself(self):
        return super().noself()

    def inst_cm(self):
        return super().cm()

    def inst_sm(self):
        return super().sm()

    @classmethod
    def cls_plain(cls):
        return super().plain()

    @classmethod
    def cls_noself(cls):
        return super().noself()

    @classmethod
    def cls_cm(cls):
        return super().cm()

    @classmethod
    def cls_sm(cls):
        return super().sm()

    def explicit_inst_plain(self):
        return super(Derived, self).plain()

    def explicit_inst_noself(self):
        return super(Derived, self).noself()

    @classmethod
    def explicit_cls_plain(cls):
        return super(Derived, cls).plain()

    @classmethod
    def explicit_cls_noself(cls):
        return super(Derived, cls).noself()

    def __new__(cls):
        return super().__new__(cls)

    def __init_subclass__(cls, **options):
        super().__init_subclass__(**options)


class Grandchild(Derived):
    pass


class ArgBase:
    @classmethod
    def make(cls, value):
        return value

    def plain_arg(self, value):
        return value

    @staticmethod
    def static_arg(value):
        return value


class ArgDerived(ArgBase):
    def inst_plain_arg(self):
        return super().plain_arg(1)

    def inst_plain_arg_missing(self):
        return super().plain_arg()

    def inst_plain_arg_extra(self):
        return super().plain_arg(1, 2)

    def inst_make(self):
        return super().make(1)

    def inst_static_arg(self):
        return super().static_arg(1)

    def inst_static_arg_missing(self):
        return super().static_arg()

    @classmethod
    def cls_make(cls):
        return super().make(1)

    @classmethod
    def cls_make_missing(cls):
        return super().make()

    @classmethod
    def cls_make_extra(cls):
        return super().make(1, 2)

    @classmethod
    def cls_plain_arg(cls):
        return super().plain_arg(1)

    @classmethod
    def cls_plain_arg_explicit_self(cls):
        return super().plain_arg(None, 1)

    @classmethod
    def cls_static_arg(cls):
        return super().static_arg(1)

    @classmethod
    def explicit_cls_make(cls):
        return super(ArgDerived, cls).make(1)

    @classmethod
    def explicit_cls_make_missing(cls):
        return super(ArgDerived, cls).make()


class Spelled:
    def __ｎew__(cls):
        return object.__new__(cls)

    def __ｉnit_subclass__(cls, **options):
        return None

    def __ｃlass_getitem__(cls, key):
        return key


def spelled_new():
    return Spelled().__ｎew__(Spelled)


def spelled_init_subclass():
    return Spelled.__ｉnit_subclass__()


def spelled_class_getitem():
    return Spelled.__ｃlass_getitem__(1)
