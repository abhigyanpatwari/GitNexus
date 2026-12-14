class A:
    def mark(self): return 'A'


class B:
    def mark(self): return 'B'


def skipped_and(p: A):
    False and (p := B())
    return p.mark()


def taken_and(p: A):
    True and (p := B())
    return p.mark()


def skipped_or(p: A):
    True or (p := B())
    return p.mark()


def taken_or(p: A):
    False or (p := B())
    return p.mark()


def zero_imaginary(p: A):
    0j and (p := B())
    return p.mark()


def empty_string(p: A):
    '' and (p := B())
    return p.mark()


def nonempty_string(p: A):
    'one' and (p := B())
    return p.mark()


class Copy:
    def __init__(self, value): self.value = value


def walrus_rhs(p: A):
    True and (p := Copy(p.mark()))
    return p.value


def skipped_ternary(p: A):
    (p := B()) if False else None
    return p.mark()


def taken_else(p: A):
    None if False else (p := B())
    return p.mark()


def uncertain_and(p: A, flag):
    flag and (p := B())
    return p.mark()


def uncertain_ternary(p: A, flag):
    (p := B()) if flag else None
    return p.mark()


def same_conditional(p: A, flag):
    flag and (p := A())
    return p.mark()


def taken_guard(p: A, flag):
    if flag and (p := B()):
        return p.mark()
    return 'skipped'


def settled_ternary(p: A, flag):
    (p := B()) if flag else (p := B())
    return p.mark()


def guard_captures(p: A):
    match [B()]:
        case [p] if False:
            return 'unreachable'
    return p.mark()


def later_case_guard(p: A):
    match [B()]:
        case [p] if False: return 'unreachable'
        case _ if p.mark() == 'B': return 'B'
    return 'unreachable'


def guard_keeps_parameter(p: A, seq):
    match seq:
        case [p] if True:
            return 'matched'
    return p.mark()


def guard_undecided(p: A, seq, flag):
    match seq:
        case [p] if flag:
            return 'matched'
    return p.mark()


class Ignore:
    def __enter__(self): pass
    def __exit__(self, *exc): return True


class Propagate:
    def __enter__(self): pass
    def __exit__(self, *exc): return False


def may_raise(flag):
    if flag: raise ValueError()


def manager(p: A, flag):
    with Ignore():
        may_raise(flag)
        p = B()
    return p.mark()


def manager_value(p: A, ctx, flag):
    with ctx:
        may_raise(flag)
        p = B()
    return p.mark()


def manager_propagates(p: A, flag):
    with Propagate():
        may_raise(flag)
        p = B()
    return p.mark()


class Fallible:
    def __init__(self, flag): may_raise(flag)
    def mark(self): return 'Fallible'


def manager_ctor(p: A, flag):
    with Ignore():
        p = Fallible(flag)
    return p.mark()


def manager_after_store(p: A, flag):
    with Ignore():
        p = B()
        may_raise(flag)
    return p.mark()


def terminal_if(p: A, flag):
    for _ in range(2):
        value = p.mark()
        p = B()
        if flag: return value
        else: return value


def terminal_finally(p: A):
    for _ in range(2):
        value = p.mark()
        p = B()
        try: pass
        finally: return value


def mixed_exits(p: A, flag):
    for _ in range(2):
        value = p.mark()
        p = B()
        if flag: return value
        else: break
    return value


def one_element(p: A):
    for _ in [0]:
        value = p.mark()
        p = B()
    return value


def splat(p: A, xs):
    seen = []
    for _ in [*xs]:
        seen.append(p.mark())
        p = B()
    return ''.join(seen)


def first_iteration(p: A):
    for i in range(2):
        if i == 0: value = p.mark()
        p = B()
    return value


def rebound_range(p: A, range):
    seen = []
    for i in range(2):
        if i == 0: seen.append(p.mark())
        p = B()
    return ''.join(seen)


def repeatable(p: A, flag):
    seen = []
    for _ in range(2):
        seen.append(p.mark())
        p = B()
        if flag: return ''.join(seen)
    return ''.join(seen)


def mixed_handler(p: A, change, fail, stop):
    seen = []
    for _ in range(2):
        try:
            if change:
                p = B()
                may_raise(fail)
                return 'returned'
            may_raise(fail)
        except ValueError:
            if stop: break
            return 'caught'
        seen.append(p.mark())
    return ''.join(seen)


def handler_resumes(p: A, change, fail, stop):
    seen = []
    for _ in range(2):
        try:
            if change:
                p = B()
                may_raise(fail)
                return 'returned'
        except ValueError:
            if stop: break
        seen.append(p.mark())
    return ''.join(seen)


if __name__ == '__main__':
    cases = (
        (skipped_and, [()], ['A']), (taken_and, [()], ['B']),
        (skipped_or, [()], ['A']), (taken_or, [()], ['B']),
        (zero_imaginary, [()], ['A']), (empty_string, [()], ['A']), (nonempty_string, [()], ['B']),
        (walrus_rhs, [()], ['A']),
        (skipped_ternary, [()], ['A']), (taken_else, [()], ['B']),
        (uncertain_and, [(False,), (True,)], ['A', 'B']),
        (uncertain_ternary, [(False,), (True,)], ['A', 'B']),
        (same_conditional, [(False,), (True,)], ['A', 'A']),
        (taken_guard, [(False,), (True,)], ['skipped', 'B']),
        (settled_ternary, [(False,), (True,)], ['B', 'B']),
        (guard_captures, [()], ['B']), (later_case_guard, [()], ['B']), (guard_keeps_parameter, [([],), ([B()],)], ['A', 'matched']),
        (guard_undecided, [([], True), ([B()], False), ([B()], True)], ['A', 'B', 'matched']),
        (manager, [(False,), (True,)], ['B', 'A']),
        (manager_value, [(Ignore(), False), (Ignore(), True)], ['B', 'A']),
        (manager_propagates, [(False,)], ['B']),
        (manager_ctor, [(False,), (True,)], ['Fallible', 'A']),
        (manager_after_store, [(False,), (True,)], ['B', 'B']),
        (terminal_if, [(False,), (True,)], ['A', 'A']), (terminal_finally, [()], ['A']),
        (mixed_exits, [(False,), (True,)], ['A', 'A']),
        (one_element, [()], ['A']), (splat, [([],), ([0, 0],)], ['', 'AB']),
        (first_iteration, [()], ['A']), (rebound_range, [(lambda _: [0, 0],)], ['AB']),
        (repeatable, [(False,), (True,)], ['AB', 'A']),
        (mixed_handler, [(False, False, False), (True, False, False), (True, True, False), (True, True, True)],
         ['AA', 'returned', 'caught', '']),
        (handler_resumes, [(False, False, False), (True, True, False), (True, True, True)], ['AA', 'BB', '']),
    )
    for function, inputs, expected in cases:
        actual = [function(A(), *args) for args in inputs]
        assert actual == expected, (function.__name__, actual, expected)
        print(function.__name__, actual)
    try:
        manager_propagates(A(), True)
    except ValueError:
        print('manager_propagates raised ValueError')
    else:
        raise AssertionError('manager swallowed ValueError')
