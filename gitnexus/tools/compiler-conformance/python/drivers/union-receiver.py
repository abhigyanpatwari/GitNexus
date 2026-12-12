import runpy
from types import NoneType, UnionType
from typing import Union, get_args, get_origin, get_type_hints
from unittest import TestCase

import app
import combining_mark
import deferred
import generic_union
import global_union
import guards
import keywords
from servers import AsyncServer, SyncServer, Unrelated

raises = TestCase().assertRaises
server_types = (AsyncServer, SyncServer)


def assert_annotation(probe, origin, arms, parameter='x'):
    hint = get_type_hints(probe)[parameter]
    assert get_origin(hint) is origin, (probe.__qualname__, hint)
    assert get_args(hint) == arms, (probe.__qualname__, hint)


# Ask CPython to evaluate the annotations as well as dispatching the calls.
# Postponed annotations allow both bodies to run even when their hints fail.
with raises(TypeError):
    get_type_hints(app.param_quoted_arms)
with raises(NameError) as missing:
    get_type_hints(app.param_unknown_arm)
assert missing.exception.name == 'Missing'

shared = (app.param_shared, app.param_typing_union, app.param_qualified_typing_union,
          app.param_qualified_arms, app.param_quoted_union)
nullable = (app.param_nullable_union, app.param_optional_union)
for probe in (app.param_shared, app.param_qualified_arms, app.param_quoted_union,
              app.param_overridden, app.HttpServer.__init__, app.QualifiedHttpServer.__init__):
    assert_annotation(probe, UnionType, server_types, 'server')
for probe in (app.param_typing_union, app.param_qualified_typing_union):
    assert_annotation(probe, Union, server_types, 'server')
assert_annotation(app.param_different_owners, UnionType, (AsyncServer, Unrelated), 'server')
assert_annotation(app.param_nullable_union, UnionType, (*server_types, NoneType), 'server')
assert_annotation(app.param_optional_union, Union, (*server_types, NoneType), 'server')
for probe in nullable:
    with raises(AttributeError):
        probe(None)
container = get_type_hints(app.container_of_union)['items']
assert get_origin(container) is list
element, = get_args(container)
assert get_origin(element) is UnionType and get_args(element) == server_types
for server_type, started in ((AsyncServer, 2), (SyncServer, 3)):
    server = server_type()
    for probe in (*shared, *nullable, app.param_quoted_arms):
        assert probe(server) == 1
    holder = app.HttpServer(server)
    assert holder.field_shared() == 1
    assert app.QualifiedHttpServer(server).field_qualified_arms() == 1
    assert app.param_overridden(server) == holder.field_overridden() == started
    with raises(AttributeError):
        app.container_of_union([server])
assert app.param_different_owners(AsyncServer()) == 1
assert app.param_different_owners(Unrelated()) == 4
assert app.param_unknown_arm(AsyncServer()) == 1

assert_annotation(combining_mark.param_combining_mark, UnionType, (combining_mark.Café, SyncServer))
for arm in (combining_mark.Café, SyncServer):
    assert combining_mark.param_combining_mark(arm()) == 1

pair = get_type_hints(generic_union.local_generic_named_union)['pair']
assert get_origin(pair) is generic_union.Union and get_args(pair) == server_types
assert generic_union.local_generic_named_union(pair()) == 5

# Replacement.__class_getitem__ returns the tuple of classes itself.
rebound = global_union.global_rebound_union.__annotations__['x']
assert type(rebound) is tuple and rebound == server_types
with raises(AttributeError):
    global_union.global_rebound_union(rebound)
for arm in server_types:
    assert global_union.global_rebound_union(arm()) == 1

# Exercise the declarations shadowed by earlier MRO entries, private-name
# mangling, or failed argument binding in the original probes.
shared_receiver = guards.Shared()
assert shared_receiver.get('k') == 'Shared.get'
assert shared_receiver.count(2) == 'Shared.count'
assert shared_receiver._Shared__hidden() == 'Shared.__hidden'
assert shared_receiver.kw(name='ok') == 'ok'
for probe in (guards.builtin_base, guards.builtin_access):
    assert_annotation(probe, UnionType, (guards.DictA, guards.DictB))
assert_annotation(guards.Holder.__init__, UnionType, (guards.DictA, guards.DictB), 'value')
for receiver in (guards.DictA(k='value'), guards.DictB(k='value')):
    assert guards.builtin_base(receiver) == 'value'
    holder = guards.Holder(receiver)
    assert holder.field_builtin() == 'value'
    for member in (guards.builtin_access(receiver), holder.field_access()):
        assert member.__self__ is receiver and member.__name__ == 'items'
assert_annotation(guards.library_base, UnionType, (guards.LibA, guards.LibB))
for receiver in (guards.LibA(k='value'), guards.LibB(k='value')):
    assert guards.library_base(receiver) == 'value'
assert_annotation(guards.complete_mro, UnionType, (guards.LocalA, guards.LocalB))
for receiver in (guards.LocalA(), guards.LocalB()):
    assert guards.complete_mro(receiver) == 'LocalFirst.get'
assert_annotation(guards.explicit_owner, UnionType, (guards.LocalA, guards.LocalFirst))
for receiver in (guards.LocalA(), guards.LocalFirst()):
    assert guards.explicit_owner(receiver) == 'LocalFirst.get'

for probe in (guards.bad_arity, guards.bad_keyword, guards.common_static, guards.private_member,
              guards.property_access, guards.method_access):
    assert_annotation(probe, UnionType, (guards.A, guards.B))
assert_annotation(guards.nullable_dunder, UnionType, (guards.A, guards.B, NoneType))
assert_annotation(guards.typing_alias, Union, (guards.A, guards.B, NoneType))
for probe in (guards.module_alias, guards.eager_union):
    assert_annotation(probe, Union, (guards.A, guards.B))
for receiver in (guards.A(), guards.B()):
    with raises(TypeError):
        guards.bad_arity(receiver)
    with raises(TypeError):
        guards.bad_keyword(receiver)
    with raises(AttributeError):
        guards.private_member(receiver)
    assert guards.nullable_dunder(receiver) == 'Shared.str'
    assert guards.common_static(receiver) == 'Shared.static'
    assert guards.method_access(receiver).__func__ is guards.Shared.go
    assert guards.property_access(receiver) == 'Shared.items'
    for probe in (guards.typing_alias, guards.module_alias, guards.eager_union):
        assert probe(receiver) == 'Shared.go'
assert guards.nullable_dunder(None) == 'None'
with raises(AttributeError):
    guards.typing_alias(None)

assert_annotation(guards.abstract_call, UnionType, (guards.Left, guards.Right))
for abstract, concrete, result in ((guards.Left, guards.LiveLeft, 'left'),
                                   (guards.Right, guards.LiveRight, 'right')):
    with raises(TypeError):
        abstract()
    receiver = concrete()
    assert guards.abstract_call(receiver) == result
    with raises(AssertionError):
        guards.Contract.run(receiver)
assert_annotation(guards.replaced_call, UnionType, (guards.DecoratedA, guards.DecoratedB))
assert guards.Decorated.run is guards.replacement
for receiver in (guards.DecoratedA(), guards.DecoratedB()):
    assert guards.replaced_call(receiver) == 'replacement'

# The custom metaclass and subscript operators each produce Pairs.
for probe in (guards.overloaded_union, guards.fake_union, guards.fake_optional,
              deferred.deferred_optional):
    receiver_type = get_type_hints(probe)['x']
    assert receiver_type is guards.Pairs
    assert probe(receiver_type()) == 'Pairs.go'
for probe in (guards.shadowed_union, guards.replaced_typing, deferred.deferred_shadow):
    assert_annotation(probe, tuple, (guards.A, guards.B))
    assert probe((guards.A(), guards.B())) == 0

assert_annotation(guards.redirected_member, UnionType, (guards.RedirectA, guards.RedirectB))
for arm in (guards.RedirectA, guards.RedirectB):
    receiver = arm()
    assert guards.redirected_member(receiver) == 'replacement'
    # Reading an ordinary attribute exercises the other __getattribute__ branch.
    assert receiver.__class__ is arm

for index in range(27):
    probe = getattr(keywords, f'binds_{index}')
    assert_annotation(probe, UnionType, (keywords.A, keywords.B))
    for arm in (keywords.A, keywords.B):
        assert probe(arm()) is None
for index in range(36):
    probe = getattr(keywords, f'refused_{index}')
    assert_annotation(probe, UnionType, (keywords.A, keywords.B))
    for arm in (keywords.A, keywords.B):
        with raises(TypeError):
            probe(arm())
for probe in (keywords.binds_chain, keywords.refused_chain):
    assert_annotation(probe, UnionType, (keywords.ChainA, keywords.ChainB))
for arm in (keywords.ChainA, keywords.ChainB):
    receiver = arm()
    assert keywords.binds_chain(receiver) is receiver
    with raises(TypeError):
        keywords.refused_chain(receiver)

# Exercise the independently runnable self-check, including both constructor
# operands and every function selected from the script's globals.
runpy.run_module('keywords', run_name='__main__', alter_sys=True)
