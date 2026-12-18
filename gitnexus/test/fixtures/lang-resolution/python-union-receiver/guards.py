from abc import ABC, abstractmethod
from collections import UserDict
import typing as t
from typing import Optional as Maybe, Union as Either
from typing import Union


class Shared:
    def go(self): return 'Shared.go'
    def __hidden(self): return 'Shared.__hidden'
    def get(self, key): return 'Shared.get'
    def count(self, value): return 'Shared.count'
    def kw(self, *, name): return name
    def __str__(self): return 'Shared.str'
    @staticmethod
    def static(): return 'Shared.static'
    @property
    def items(self): return 'Shared.items'


class A(Shared): pass
class B(Shared): pass
class DictA(dict, Shared): pass
class DictB(dict, Shared): pass
class LibA(UserDict, Shared): pass
class LibB(UserDict, Shared): pass
class LocalFirst:
    def get(self, key): return 'LocalFirst.get'
class LocalA(LocalFirst, Shared): pass
class LocalB(LocalFirst, Shared): pass


def builtin_base(x: DictA | DictB): return x.get('k')
def library_base(x: LibA | LibB): return x.get('k')
def complete_mro(x: LocalA | LocalB): return x.get('k')
def explicit_owner(x: LocalA | LocalFirst): return x.get('k')
def bad_arity(x: A | B): return x.go(1)
def bad_keyword(x: A | B): return x.kw(bad=2)
def nullable_dunder(x: A | B | None): return x.__str__()
def common_static(x: A | B): return x.static()
def builtin_access(x: DictA | DictB): return x.items
def property_access(x: A | B): return x.items
def method_access(x: A | B): return x.go


class Holder:
    def __init__(self, value: DictA | DictB): self.value = value
    def field_builtin(self): return self.value.get('k')
    def field_access(self): return self.value.items


class Contract(ABC):
    @abstractmethod
    def run(self): raise AssertionError('abstract')
class Left(Contract): pass
class Right(Contract): pass
class LiveLeft(Left):
    def run(self): return 'left'
class LiveRight(Right):
    def run(self): return 'right'
def abstract_call(x: Left | Right): return x.run()


def replacement(obj): return 'replacement'
def install(fn): return replacement
class Decorated:
    @install
    def run(self): raise AssertionError('original')
class DecoratedA(Decorated): pass
class DecoratedB(Decorated): pass
def replaced_call(x: DecoratedA | DecoratedB): return x.run()


class Pairs:
    @classmethod
    def __class_getitem__(cls, args): return cls
    def go(self): return 'Pairs.go'
class Factory(type):
    def __or__(cls, other): return Pairs
class WithMeta(Shared, metaclass=Factory): pass
class MetaA(WithMeta): pass
class MetaB(WithMeta): pass
def overloaded_union(x: MetaA | MetaB): return x.go()


class Hints:
    Union = Optional = Pairs
def fake_union(x: Hints.Union[A, B]): return x.go()
def fake_optional(x: Hints.Optional[A | B]): return x.go()
def typing_alias(x: Maybe[Either['A', 'B']]): return x.go()
def module_alias(x: t.Union[A, B]): return x.go()
def eager_union(x: Union[A, B]): return x.go()
Union = tuple
def shadowed_union(x: Union[A, B]): return x.count(2)


def private_member(x: A | B): return x.__hidden()


class Redirect(Shared):
    def __getattribute__(self, name):
        if name == 'go': return lambda: 'replacement'
        return object.__getattribute__(self, name)
class RedirectA(Redirect): pass
class RedirectB(Redirect): pass
def redirected_member(x: RedirectA | RedirectB): return x.go()


original_union = t.Union
t.Union = tuple
def replaced_typing(x: t.Union[A, B]): return x.count(2)
t.Union = original_union
