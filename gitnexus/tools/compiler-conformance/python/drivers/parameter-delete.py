from app import (
    A,
    deleted,
    initial,
    restored,
    sibling,
)

def check_deletion(fn):
    try:
        fn(A())
    except UnboundLocalError:
        return
    raise AssertionError('the deleted variable was still bound')


check_deletion(deleted)
check_deletion(initial)
assert restored(A()) == 'A'
assert [sibling(A(), drop) for drop in (False, True)] == ['A', 'deleted']
