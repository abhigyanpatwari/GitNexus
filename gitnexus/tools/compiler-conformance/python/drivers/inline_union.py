"""Exercise the receiver types produced by CPython's evaluated annotations."""

import typing
from contextlib import contextmanager
from unittest import TestCase


raises = TestCase().assertRaises


@contextmanager
def restore_typing_union():
    original = typing.Union
    try:
        yield
    finally:
        typing.Union = original


def assert_union_dispatch(annotation, arms, call, expected, *, nullable=False):
    parameters = (*arms, type(None)) if nullable else arms
    assert typing.get_origin(annotation) is typing.Union, annotation
    assert typing.get_args(annotation) == parameters, annotation
    for arm in arms:
        assert call(arm()) == expected, arm
    if nullable:
        with raises(AttributeError) as error:
            call(None)
        assert error.exception.obj is None


def assert_container_refusal(annotation, container, parameters, call):
    assert typing.get_origin(annotation) is container, annotation
    assert typing.get_args(annotation) == parameters, annotation
    value = annotation()
    assert type(value) is container
    with raises(AttributeError) as error:
        call(value)
    assert error.exception.obj is value
