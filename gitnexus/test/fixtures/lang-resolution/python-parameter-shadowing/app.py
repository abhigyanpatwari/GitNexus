class Address:
    failure = None
    again = False

    def before(self):
        if self.failure:
            raise self.failure
        return self.again
    def after(self): pass
    def save(self): pass


class PUser:
    def before(self): pass
    def after(self): pass
    def save(self): pass

    def __enter__(self) -> "PUser":
        return self

    def __exit__(self, *args): pass


def control(l: Address):
    l.save()


def assign_after(l: Address):
    l = PUser()
    l.save()


def call_before(l: Address):
    l.before()
    l = PUser()
    l.save()


def loop_rebind(l: Address, users: list[PUser]):
    l.before()
    for l in users:
        l.save()


def control_loop(users: list[PUser]):
    for u in users:
        u.save()


def control_with():
    with PUser() as u:
        u.save()


def with_as(l: Address):
    l.before()
    with PUser() as l:
        l.save()


def make_user() -> PUser:
    return PUser()


def make_address() -> Address:
    return Address()


def reassign_calls(l: Address, c: bool):
    l = make_user() if c else None
    l.before()
    l = make_address() if c else None
    l.save()


def branch(l: Address, c: bool):
    if c:
        l = PUser()
        l.save()
    else:
        l.after()


def branch_loop(l: Address, users: list[PUser], c: bool):
    if c:
        for l in users:
            l.save()
    else:
        l.after()


def branch_call(l: Address, c: bool):
    if c:
        l = make_user()
        l.save()
    else:
        l.after()


class Factory:
    def make(self) -> PUser:
        return PUser()


def branch_member_call(l: Address, factory: Factory, c: bool):
    if c:
        l = factory.make()
        l.save()
    else:
        l.after()


def branch_join(l: Address, c: bool):
    if c:
        l = PUser()
    else:
        l.before()
    l.save()


def branch_nested(l: Address, c: bool, d: bool):
    if c:
        if d:
            l = PUser()
        else:
            l.before()
        l.save()
    else:
        l.after()


def branch_match(l: Address, k: int):
    match k:
        case 1:
            l = PUser()
            l.save()
        case _:
            l.after()


def branch_except(l: Address):
    try:
        l.before()
    except ValueError:
        l = PUser()
        l.save()
    except KeyError:
        l.after()


def branch_if_only(l: Address, c: bool):
    if c:
        l = PUser()
        l.save()
    l.after()


def branch_both(l: Address, c: bool):
    if c:
        l = PUser()
    else:
        l = PUser()
    l.save()


def branch_both_differ(l: Address, c: bool):
    if c:
        l = PUser()
    else:
        l = Address()
    l.save()


def branch_both_rebound(l: Address, c: bool):
    if c:
        l = PUser()
        l = Address()
    else:
        l = PUser()
    l.save()


def branch_call_join(l: Address, c: bool):
    if c:
        l = make_user()
    else:
        l.before()
    l.save()


def match_both(l: Address, k: int):
    match k:
        case 1:
            l = PUser()
        case _:
            l = PUser()
    l.save()


def except_finally(l: Address):
    try:
        l.before()
    except ValueError:
        l = PUser()
    finally:
        l.save()


def except_group(l: Address):
    try:
        l.before()
    except* ValueError:
        l = PUser()
    except* KeyError:
        l.save()
    else:
        l.after()


# Three handlers: the ones after the rebinding read neither type.
def except_group_first_of_three(l: Address):
    try:
        l.before()
    except* ValueError:
        l = PUser()
    except* KeyError:
        l.save()
    except* OSError:
        l.save()
    else:
        l.after()


def except_group_middle_of_three(l: Address):
    try:
        pass
    except* ValueError:
        l.before()
    except* KeyError:
        l = PUser()
    except* OSError:
        l.save()
    else:
        l.after()


def try_body_except(l: Address):
    try:
        l.before()
        l = PUser()
    except ValueError:
        return l.save()


def try_body_else(l: Address):
    try:
        l.before()
        l = PUser()
    except ValueError:
        l.after()
    else:
        l.save()


def try_body_join(l: Address):
    try:
        l = PUser()
    except ValueError:
        pass
    l.save()


def try_body_handler_returns(l: Address):
    try:
        l = PUser()
    except ValueError:
        return
    l.save()


def try_body_finally(l: Address):
    try:
        l.before()
        l = PUser()
    finally:
        l.after()
    l.save()


def try_body_returns_finally(l: Address):
    try:
        l = PUser()
        return
    finally:
        l.save()


def try_body_returns_in_arm(l: Address, c: bool):
    if c:
        try:
            l = PUser()
            return
        finally:
            l.before()
    l.save()


def try_body_breaks_in_arm(l: Address, xs: list[int], c: bool):
    for x in xs:
        if c:
            try:
                l = PUser()
                break
            except ValueError:
                return
        l.before()
    l.after()


def try_body_returns_handler_breaks(l: Address, xs: list[int]):
    for x in xs:
        try:
            l = PUser()
            l.after()
            return
        except ValueError:
            break
    l.save()


def try_body_returns_handler_breaks_inside(l: Address, xs: list[int], c: bool):
    for x in xs:
        try:
            l = PUser()
            l.after()
            return
        except ValueError:
            if c:
                break
            return
    l.save()


def try_body_returns_handler_continues_inside(l: Address, xs: list[int], c: bool):
    for x in xs:
        l.before()
        try:
            l = PUser()
            l.after()
            return
        except ValueError:
            if c:
                continue
            raise
    l.save()


def try_arm_returns_handler_may_break(l: Address, xs: list[int], c: bool, d: bool):
    for x in xs:
        try:
            if c:
                l = PUser()
                l.after()
                return
            l.before()
        except ValueError:
            if d:
                break
            return
        l.save()


def try_arm_returns_finally_may_break(l: Address, xs: list[int], d: bool):
    for x in xs:
        l.before()
        try:
            if d:
                l = PUser()
                l.after()
                return
        finally:
            if d:
                break
        l.save()


def try_body_returns_finally_breaks(l: Address, xs: list[int]):
    for x in xs:
        try:
            l = PUser()
            l.after()
            return
        finally:
            break
    l.save()


def try_body_returns_handler_continues(l: Address, xs: list[int]):
    for x in xs:
        l.before()
        try:
            l = PUser()
            l.after()
            return
        except ValueError:
            continue
    l.save()


def try_body_breaks_handler_continues(l: Address, xs: list[int]):
    for x in xs:
        l.before()
        try:
            l = PUser()
            l.after()
            break
        except ValueError:
            continue
    l.save()


def loop_zero_trip(l: Address, users: list[PUser]):
    for l in users:
        l.before()
    l.save()


def loop_body_rebind(l: Address, xs: list[int]):
    for x in xs:
        l = PUser()
        l.before()
    l.save()


def while_body_rebind(l: Address, c: bool):
    while c:
        l = PUser()
        l.before()
    l.save()


def loop_body_returns(l: Address, xs: list[int]):
    for x in xs:
        l = PUser()
        return l.before()
    l.save()


def loop_arm_breaks(l: Address, xs: list[int], c: bool):
    for x in xs:
        if c:
            l = PUser()
            break
        l.before()
    l.save()


def join_alias_differs(l: Address, u: Address, c: bool):
    if c:
        u = Address()
        l = u
    else:
        u = PUser()
        l = u
    l.save()


def join_alias_same(l: Address, u: PUser, c: bool):
    if c:
        l = u
    else:
        l = u
    l.save()


def arm_returns(l: Address, c: bool):
    if c:
        l = PUser()
        return l.before()
    return l.save()


def arm_else_returns(l: Address, c: bool):
    if c:
        l = PUser()
    else:
        return
    l.save()


def except_arm_raises(l: Address):
    try:
        l.before()
    except ValueError:
        l = PUser()
        raise
    l.save()


def except_arm_returns_finally(l: Address):
    try:
        l.before()
    except ValueError:
        l = PUser()
        return
    finally:
        l.after()
    l.save()


def except_arm_breaks_finally(l: Address, xs: list[int]):
    for x in xs:
        try:
            l.before()
        except ValueError:
            l = PUser()
            break
        finally:
            l.save()
        l.after()


def except_group_arm_raises_finally(l: Address, c: bool):
    try:
        l.before()
    except* ValueError:
        if c:
            l = PUser()
            raise
    except* KeyError:
        l.after()
    finally:
        l.after()
    l.save()


def loop_target_returns(l: Address, users: list[PUser]):
    for l in users:
        return l.before()
    l.save()


def try_body_finally_rebinds(l: Address):
    try:
        l = PUser()
    finally:
        l = Address()
    l.save()


def try_body_later_arm(l: Address, c: bool):
    try:
        l = PUser()
        if c:
            l = Address()
    except ValueError:
        return
    else:
        l.after()
    l.save()


def loop_arm_continues(l: Address, xs: list[int], c: bool):
    for x in xs:
        if c:
            l = PUser()
            continue
        l.before()


def while_arm_continues(l: Address, c: bool, d: bool):
    while d:
        if c:
            l = PUser()
            continue
        l.before()


def loop_nested_arm_continues(l: Address, xs: list[int], c: bool, d: bool):
    for x in xs:
        if c:
            if d:
                l = PUser()
                continue
            l.before()
        l.after()


def loop_else_arm_continues(l: Address, xs: list[int], c: bool):
    for x in xs:
        if c:
            l.before()
        else:
            l = PUser()
            continue
        l.after()


def loop_try_arm_continues(l: Address, xs: list[int], c: bool):
    for x in xs:
        try:
            if c:
                l = PUser()
                continue
            l.before()
        except ValueError:
            pass
        l.after()


def for_else_after_break(l: Address, xs: list[int], c: bool):
    for x in xs:
        if c:
            break
    else:
        l = PUser()
        l.before()
    l.save()


def while_else_after_break(l: Address, c: bool, d: bool):
    while d:
        if c:
            break
    else:
        l = PUser()
    l.save()


def for_else_no_break(l: Address, xs: list[int]):
    for x in xs:
        l.before()
    else:
        l = PUser()
    l.save()


def for_else_inner_break(l: Address, xs: list[int], ys: list[int]):
    for x in xs:
        for y in ys:
            break
    else:
        l = PUser()
    l.save()


from contextlib import suppress


def risky(): pass


def with_suppress_body(l: Address):
    with suppress(ValueError):
        risky()
        l = PUser()
        l.before()
    l.save()


def try_finally_returns_in_suppress(l: Address):
    with suppress(ValueError):
        try:
            l = PUser()
            l.after()
            return
        finally:
            pass
    l.save()


def suppress_body_returns(l: Address):
    with suppress(ValueError):
        l = PUser()
        l.after()
        return
    l.save()


def loop_back_edge(l: Address, xs: list[int]):
    for x in xs:
        l.before()
        l = PUser()


def while_condition_back_edge(l: Address):
    while l.before():
        l = PUser()


def loop_back_edge_earlier(l: Address, xs: list[int]):
    for x in xs:
        l = Address()
        l.before()
        l = PUser()


def loop_back_edge_target(l: Address, users: list[PUser]):
    for l in users:
        l.before()
        l = Address()


def loop_back_edge_returns(l: Address, xs: list[int], c: bool):
    for x in xs:
        l.before()
        if c:
            l = PUser()
            return l.after()


class PGlobal:
    def before(self): pass
    def after(self): pass
    def save(self): pass


gx = PGlobal()


def untyped_owner(gx: Address, c: bool):
    if c:
        gx = PUser()
    gx.after()


def untyped_loop_owner(gx: Address, xs):
    for gx in xs:
        gx.save()
    gx.after()


import contextlib as cl
from contextlib import suppress as quiet


class Manager:
    def suppress(self) -> PUser:
        return PUser()


def with_method_suppress(l: Address, manager: Manager):
    with manager.suppress():
        l = PUser()
    l.save()


def with_module_alias_suppress(l: Address):
    with cl.suppress(ValueError):
        l = PUser()
    l.save()


def with_aliased_suppress(l: Address):
    with quiet(ValueError):
        l = PUser()
    l.save()


def with_loop_target_suppress(l: Address, managers):
    for suppress in managers:
        with suppress(ValueError):
            l = PUser()
        l.save()
