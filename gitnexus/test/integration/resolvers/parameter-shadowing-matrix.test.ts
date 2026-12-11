/**
 * Cross-language matrix for #4483: a local or loop variable that reuses a
 * parameter's name must not keep the parameter's type.
 *
 * Every fixture declares two classes with the SAME method names (`before`,
 * `after`, `save`), so only the receiver's type can pick the target — a
 * name-only fallback cannot make a row pass. Each row names one caller and the
 * exact set of CALLS targets it emits.
 *
 * Languages split by where they put the shadowing local:
 *
 * - Python, PHP, Kotlin and Swift declare it in the parameter's own scope, so
 *   the scope keeps one fact per name. The parameter now stays that fact and
 *   the later declaration becomes a `TypeBindingTakeover` owning the name from
 *   its end on (see `splitTypeBindingTakeovers` in `scope-extractor.ts`). A
 *   local inside an inner block keeps the name only to the block's end: Kotlin
 *   and Swift, whose blocks are not scopes, mark it with `@type-binding.extent`.
 *   Python and PHP variables are function-scoped, so a local keeps the name
 *   after its block; only a rebinding in one arm of a branch (for PHP, also
 *   in a `foreach`, which may run zero times) is confined to that arm. After the statement that joins the arms the arm may not have
 *   run, so the name continues untyped there (`@type-binding.resume` with
 *   `@type-binding.untyped`); PHP keeps the type when every arm of an
 *   `if`/`else` constructs the same class.
 * - TypeScript, Rust and C++ give the local its own block scope, so they
 *   resolved correctly before #4483. They are pinned here so the takeover
 *   split cannot regress them — in particular the owner's `partial` shape,
 *   where a shadow inside an inner block must not leak past the block.
 *
 * A `known-gap` row records what the resolver emits today, with a one-line
 * reason and a comment naming the target it should reach. It is asserted
 * exactly, so a fix turns it red and must flip it to `resolves`. Each loop,
 * `with` or `catch` gap sits beside a control row without shadowing, which
 * separates a #4483 gap from a binder the language never types.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';
import type { PipelineResult } from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { SupportedLanguages } from 'gitnexus-shared';

interface Row {
  readonly name: string;
  /** Exact node id of the function holding the calls. */
  readonly callerId: string;
  /** Every distinct CALLS target id, sorted. */
  readonly targets: readonly string[];
  readonly status: 'resolves' | 'known-gap';
  /** Why a `known-gap` row does not resolve yet. */
  readonly reason?: string;
}

interface LanguageCase {
  readonly language: `${SupportedLanguages}`;
  readonly file: string;
  readonly source: string;
  readonly rows: readonly Row[];
}

// ── Python ───────────────────────────────────────────────────────────────────
// A rebinding in a branch arm keeps its type to the end of the arm. After the
// statement that joins the arms it continues untyped (the arm may not have
// run), unless every arm of an `if`/`else` or a `match` ending in a catch-all
// case that reaches the join ends by assigning the name the same way (see
// `branch-arms.ts`). An arm ending in `return`/`raise`/`break` reaches only
// where the jump lands; one ending in `continue` reaches the rest of its loop
// body untyped. A loop body, which may run zero times, a loop's `else` that a
// `break` skips, a `try` body, which a handler or `finally` may follow after
// only part of it, and a `with suppress(...)` body confine a rebinding the
// same way. A loop body that runs again with the rebinding's value reads the
// name untyped before the rebinding too.
const PY_FILE = 'app.py';
const PY_SOURCE = `class Address:
    def before(self): pass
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
`;
const pyM = (name: string) => `Method:${PY_FILE}:${name}#0`;

// ── PHP ──────────────────────────────────────────────────────────────────────
// A rebinding in an arm that may not run (an `if` arm, a `catch`, a loop body,
// a `switch` case, a `try` body a handler can interrupt) keeps its type to the
// end of the arm and continues untyped after the join; an arm that returns or
// throws never reaches the join (see `confineBranchRebinding` in
// `php/captures.ts`).
const PHP_FILE = 'app.php';
const PHP_SOURCE = `<?php
class Address { public function before() {} public function after() {} public function save() {} }
class HUser { public function before() {} public function after() {} public function save() {} }
class HErr extends Exception { public function before() {} public function after() {} public function save() {} }
function control(Address $l) { $l->save(); }
function assignAfter(Address $l) { $l = new HUser(); $l->save(); }
function callBefore(Address $l) { $l->before(); $l = new HUser(); $l->save(); }
/** @param HUser[] $users */
function loopRebind(Address $l, array $users) { $l->before(); foreach ($users as $l) { $l->save(); } }
/** @param HUser[] $users */
function controlLoop(array $users) { foreach ($users as $u) { $u->save(); } }
function controlCatch() { try { } catch (HErr $u) { $u->save(); } }
function catchRebind(Address $l) { $l->before(); try { $l->after(); } catch (HErr $l) { $l->save(); } }
function makeErr(): HErr { return new HErr(); }
/** @param HUser[] $users */
function loopThenCall(Address $l, array $users) { foreach ($users as $l) { $l->before(); } $l = makeErr(); $l->save(); }
function branch(Address $l, bool $c) { if ($c) { $l = new HUser(); $l->save(); } else { $l->after(); } }
function branchCall(Address $l, bool $c) { if ($c) { $l = makeErr(); $l->save(); } else { $l->after(); } }
function branchJoin(Address $l, bool $c) { if ($c) { $l = new HUser(); } else { $l->before(); } $l->save(); }
function branchElseIf(Address $l, bool $c, bool $d) { if ($c) { $l = new HUser(); $l->save(); } else if ($d) { $l->after(); } }
/** @param HUser[] $users */
function branchLoop(Address $l, array $users, bool $c) { if ($c) { foreach ($users as $l) { $l->save(); } } else { $l->after(); } }
function branchCatch(Address $l) { try { $l->before(); } catch (HErr $e) { $l = new HUser(); $l->save(); } catch (Exception $e) { $l->after(); } }
function untypedForeach(Address $l, array $xs) { foreach ($xs as $l) { $l->save(); } }
function lastCatch(Address $l) { try { $l->before(); } catch (HErr $e) { $l = new HUser(); $l->save(); } $l->after(); }
function catchFinally(Address $l) { try { $l->before(); } catch (HErr $e) { $l = new HUser(); $l->save(); } catch (Exception $e) { $l->before(); } finally { $l->after(); } }
function oneArm(Address $l, bool $c) { if ($c) { $l = new HUser(); $l->save(); } $l->after(); }
function elseArm(Address $l, bool $c) { if ($c) { $l->before(); } else { $l = new HUser(); $l->save(); } $l->after(); }
function oneArmCall(Address $l, bool $c) { if ($c) { $l = makeErr(); } $l->save(); }
function joinSameClass(Address $l, bool $c) { if ($c) { $l = new HUser(); } else { $l = new HUser(); } $l->save(); }
function joinOtherClass(Address $l, bool $c) { if ($c) { $l = new HUser(); } else { $l = new HErr(); } $l->save(); }
function joinNoElse(Address $l, bool $c, bool $d) { if ($c) { $l = new HUser(); } elseif ($d) { $l = new HUser(); } $l->save(); }
/** @param HUser[] $users */
function loopAfter(Address $l, array $users) { foreach ($users as $l) { $l->before(); } $l->save(); }
/** @param HUser[] $users */
function loopRefAfter(Address $l, array $users) { foreach ($users as &$l) { $l->before(); } $l->save(); }
/** @param HUser[] $users */
function loopPairAfter(Address $l, array $users) { foreach ($users as $k => $l) { $l->before(); } $l->save(); }
function untypedLoopAfter(Address $l, array $xs) { foreach ($xs as $l) { $l->before(); } $l->save(); }
function loopAssignAfter(Address $l, array $xs) { foreach ($xs as $x) { $l = new HUser(); $l->save(); } $l->after(); }
function risky() {}
function tryRebindCatch(Address $l) { try { risky(); $l = new HUser(); $l->before(); } catch (HErr $e) { return $l->save(); } }
function tryRebindFinally(Address $l) { try { risky(); $l = new HUser(); } finally { $l->save(); } }
function tryRebindCatchReturns(Address $l) { try { risky(); $l = new HUser(); } catch (HErr $e) { return; } $l->save(); }
function tryRebindCatchFalls(Address $l) { try { risky(); $l = new HUser(); } catch (HErr $e) { risky(); } $l->save(); }
function whileBreak(Address $l, bool $c) { while ($c) { $l = new HUser(); $l->before(); break; } if (!$c) { $l->save(); } }
function forRebind(Address $l, int $n) { for ($i = 0; $i < $n; $i++) { $l = new HUser(); $l->before(); } $l->save(); }
function doRebind(Address $l, bool $c) { do { $l = new HUser(); } while ($c); $l->save(); }
function doSkip(Address $l, bool $c) { do { if ($c) { continue; } $l = new HUser(); } while (false); $l->save(); }
function armReturns(Address $l, bool $c) { if ($c) { $l = new HUser(); return $l->before(); } return $l->save(); }
function armThrows(Address $l, bool $c) { if ($c) { $l = new HUser(); throw new HErr(); } $l->save(); }
function joinElseReturns(Address $l, bool $c) { if ($c) { $l = new HUser(); } else { return; } $l->save(); }
/** @param HUser[] $users */
function loopReturns(Address $l, array $users) { foreach ($users as $l) { return $l->before(); } $l->save(); }
function armReturnsFinally(Address $l, bool $c) { try { if ($c) { $l = new HUser(); return; } } finally { $l->save(); } }
function armThrowsCaught(Address $l, bool $c) { try { if ($c) { $l = new HUser(); throw new HErr(); } } catch (HErr $e) { $l->save(); } }
function closureWrite(Address $l, bool $c) { if ($c) { $l = new HUser(); $f = function () { $l = new HErr(); }; } else { $l = new HUser(); } $l->save(); }
function arrowWrite(Address $l, bool $c) { if ($c) { $l = new HUser(); $f = fn() => $l = new HErr(); } else { $l = new HUser(); } $l->save(); }
function catchReturnsFinally(Address $l) { try { $l->before(); } catch (HErr $e) { $l = new HUser(); return; } finally { $l->save(); } $l->after(); }
function altSyntaxReturns(Address $l, bool $c) { if ($c): $l = new HUser(); return; endif; $l->save(); }
function armEndsEveryPath(Address $l, bool $c, bool $d) { if ($c) { $l = new HUser(); if ($d) { return; } else { throw new HErr(); } } $l->save(); }
function armBreaksLoop(Address $l, array $xs) { foreach ($xs as $x) { if ($x) { $l = new HUser(); break; } } $l->save(); }
function tryOverwritten(Address $l) { try { $l = new HErr(); risky(); $l = new HUser(); } catch (HErr $e) { return; } $l->save(); }
class UserTeam {
  /** @var HUser[] */
  public array $members = [];
  public function own(Address $l) { foreach ($this->members as $l) { $l->save(); } }
  public function other(Address $l, AdminTeam $elsewhere) { foreach ($elsewhere->members as $l) { $l->save(); } }
  /** @param HErr[] $members */
  public function ownParamCollision(Address $l, array $members) { foreach ($this->members as $l) { $l->save(); } }
}
class AdminTeam {
  /** @var HErr[] */
  public array $members = [];
}
function armSwitchBreakReturns(Address $l, bool $c, int $x) { if ($c) { $l = new HUser(); switch ($x) { case 1: risky(); break; } return; } $l->save(); }
function armLoopBreakReturns(Address $l, bool $c, array $xs) { if ($c) { $l = new HUser(); foreach ($xs as $x) { if ($x) { break; } } return; } $l->save(); }
function doSwitchBreak(Address $l, bool $c, int $x) { do { switch ($x) { case 1: risky(); break; } $l = new HUser(); } while ($c); $l->save(); }
function doInnerContinue(Address $l, bool $c, array $xs) { do { foreach ($xs as $x) { continue; } $l = new HUser(); } while ($c); $l->save(); }
function doBreakOuter(Address $l, bool $c, array $xs) { do { foreach ($xs as $x) { break 2; } $l = new HUser(); } while ($c); $l->save(); }
function tryNestedFinally(Address $l) { try { try { risky(); $l = new HUser(); } finally { risky(); } } catch (HErr $e) { return; } $l->save(); }
function tryIfElseBody(Address $l, bool $c) { try { risky(); if ($c) { $l = new HUser(); } else { $l = new HUser(); } } catch (HErr $e) { return; } $l->save(); }
function tryTailCatch(Address $l) { try { risky(); $l = new HUser(); } catch (HErr $e) { return $l->save(); } }
function tryTailThenFinally(Address $l) { try { risky(); $l = new HUser(); } catch (HErr $e) { $l->before(); } finally { $l->after(); } }
function tryFinallyWrites(Address $l) { try { risky(); $l = new HUser(); } finally { $l = new HErr(); } $l->save(); }
function tryFinallyMayWrite(Address $l, bool $d) { try { risky(); $l = new HUser(); } finally { if ($d) { $l = new HErr(); } } $l->save(); }
function switchCaseNoMatch(Address $l, int $x) { switch ($x) { case 1: $l = new HUser(); $l->before(); break; } $l->save(); }
function switchCaseFallsInto(Address $l, int $x) { switch ($x) { case 1: $l = new HUser(); case 2: $l->save(); } }
function switchCaseReturns(Address $l, int $x) { switch ($x) { case 1: $l = new HUser(); return; } $l->save(); }
function switchCaseBreaks(Address $l, int $x) { switch ($x) { case 1: $l = new HUser(); break; case 2: $l->save(); } $l->after(); }
class PromotedTeam {
  /** @param HUser[] $members */
  public function __construct(Address $l, private array $members) { foreach ($this->members as $l) { $l->save(); } }
}
class HGlobal { public function before() {} public function after() {} public function save() {} }
$gx = new HGlobal();
function untypedOwner(Address $gx, bool $c) { if ($c) { $gx = new HUser(); } $gx->after(); }
function untypedForeachOwner(Address $gx, array $xs) { foreach ($xs as $gx) { $gx->save(); } $gx->after(); }
class StaticHost {
  public function save() {}
  public function viaClosure() { $f = function () { $this->save(); }; }
}
function joinUnset(Address $l, bool $c) { if ($c) { $l = new HUser(); unset($l); } else { $l = new HUser(); } $l->save(); }
function armBreaksBeforeUse(Address $l, array $xs) { foreach ($xs as $x) { if ($x) { $l = new HUser(); break; } $l->save(); } }
function armContinuesBeforeUse(Address $l, array $xs) { foreach ($xs as $x) { if ($x) { $l = new HUser(); continue; } $l->save(); } }
function armBreaksDo(Address $l, bool $c) { do { if ($c) { $l = new HUser(); break; } $l->before(); } while ($c); $l->save(); }
`;
const phpM = (name: string) => `Method:${PHP_FILE}:${name}#0`;

// ── Kotlin ───────────────────────────────────────────────────────────────────
const KT_FILE = 'App.kt';
const KT_SOURCE = `class Address {
    fun before() {}
    fun after() {}
    fun save() {}
}

class KUser {
    fun before() {}
    fun after() {}
    fun save() {}
}

fun control(l: Address) {
    l.save()
}

fun annotatedLocal(l: Address) {
    l.before()
    val l: KUser = KUser()
    l.save()
}

fun inferredLocal(l: Address) {
    l.before()
    val l = KUser()
    l.save()
}

fun partial(l: Address, flag: Boolean) {
    l.before()
    if (flag) {
        val l = KUser()
        l.save()
    }
    l.after()
}

class KAddressLoop {
    fun body() {}
    fun check(): Boolean = false
    fun after() {}
}

class KUserLoop {
    fun body() {}
    fun check(): Boolean = false
    fun after() {}
}

fun doWhileLocal() {
    do {
        val local = KUserLoop()
        local.body()
    } while (local.check())
}

fun doWhileShadow(l: KAddressLoop) {
    do {
        val l = KUserLoop()
        l.body()
    } while (l.check())
    l.after()
}

fun doWhileNested(l: KAddressLoop, flag: Boolean) {
    do {
        if (flag) {
            val l = KUserLoop()
            l.body()
        }
    } while (l.check())
}

fun aliasAfterBlock(l: Address, flag: Boolean) {
    if (flag) {
        val l = KUser()
        val inner = l
        inner.save()
    }
    val copy = l
    copy.after()
}

fun aliasControl(l: Address) {
    val copy = l
    copy.after()
}

fun aliasAfterLambda(l: Address) {
    run {
        val l = KUser()
        l.save()
    }
    val copy = l
    copy.after()
}

fun aliasLoopVariable(us: List<KUser>) {
    val l = Address()
    for (l in us) {
        val c = l
        c.after()
    }
}

fun aliasLambdaParameter(us: List<KUser>) {
    val l = Address()
    us.forEach { l ->
        val c = l
        c.after()
    }
}

fun aliasUntypedLocal(flag: Boolean) {
    val l = Address()
    if (flag) {
        val l = unknownThing()
        val c = l
        c.after()
    }
}

fun aliasCatchParameter() {
    val l = Address()
    try {
    } catch (l: Exception) {
        val c = l
        c.after()
    }
}

fun catchParameterHidesLocal() {
    val l = Address()
    try {
    } catch (l: Exception) {
        l.after()
    }
}

class KErr : Exception() {
    fun after() {}
}

fun catchParameterTyped(l: Address) {
    try {
    } catch (l: KErr) {
        val c = l
        c.after()
    }
    l.save()
}

fun aliasAfterLoopReadsLocal(us: List<KUser>) {
    val l = Address()
    for (l in us) {
        l.save()
    }
    val c = l
    c.after()
}
`;
const ktM = (name: string) => `Method:${KT_FILE}:${name}#0`;

// ── Swift ────────────────────────────────────────────────────────────────────
const SWIFT_FILE = 'App.swift';
const SWIFT_SOURCE = `class Address { func before() {} func after() {} func save() {} }
class User { func before() {} func after() {} func save() {} }
func control(_ l: Address) { l.save() }
func shAddr(_ l: Address) { let l = User(); l.save() }
func shBefore(_ l: Address) { l.before(); let l = User(); l.save() }
func partial(_ l: Address, _ flag: Bool) { l.before(); if flag { let l = User(); l.save() }; l.after() }
func findUser() -> User? { return User() }
func guardSole(_ l: Address, _ flag: Bool) { if flag { guard let l = findUser() else { l.after(); return } } }
`;
const swiftM = (name: string) => `Function:${SWIFT_FILE}:${name}#0`;

// ── TypeScript ───────────────────────────────────────────────────────────────
const TS_FILE = 'src/app.ts';
const TS_SOURCE = `export class Address { before(): void {} after(): void {} save(): void {} }
export class User { before(): void {} after(): void {} save(): void {} }
export function control(l: Address): void { l.save(); }
export function innerBlock(l: Address): void { { const l = new User(); l.save(); } }
export function forOf(l: Address, users: User[]): void { l.before(); for (const l of users) { l.save(); } l.after(); }
export function partial(l: Address, flag: boolean): void { l.before(); if (flag) { const l = new User(); l.save(); } l.after(); }
export function destructuredVar({ l }: { l: Address }): void { var l = new User(); l.save(); }
export function destructuredWrite({ l }: { l: Address }, flag: boolean): void { l = new User(); l.save(); if (flag) { l = new User(); l.after(); } }
`;
const tsM = (name: string) => `Method:${TS_FILE}:${name}#0`;

// ── Rust ─────────────────────────────────────────────────────────────────────
const RS_FILE = 'src/lib.rs';
const RS_SOURCE = `pub struct Address;
impl Address { pub fn before(&self) {} pub fn after(&self) {} pub fn save(&self) {} }
pub struct User;
impl User { pub fn new() -> User { User } pub fn before(&self) {} pub fn after(&self) {} pub fn save(&self) {} }
pub fn control(l: &Address) { l.save(); }
pub fn let_after(l: &Address) { let l = User::new(); l.save(); }
pub fn call_before(l: &Address) { l.before(); let l = User::new(); l.save(); }
pub fn for_loop(l: &Address, users: Vec<User>) { l.before(); for l in users { l.save(); } l.after(); }
pub fn partial(l: &Address, flag: bool) { l.before(); if flag { let l = User::new(); l.save(); } l.after(); }
`;
const rsM = (name: string) => `Function:${RS_FILE}:${name}#0`;

// ── C++ ──────────────────────────────────────────────────────────────────────
const CPP_FILE = 'app.cpp';
const CPP_SOURCE = `class Address { public: void before() {} void after() {} void save() {} };
class User { public: void before() {} void after() {} void save() {} };
void control(Address l) { l.save(); }
void partial(Address l, bool flag) { l.before(); if (flag) { User l; l.save(); } l.after(); }
`;
const cppM = (name: string) => `Method:${CPP_FILE}:${name}#0`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'python',
    file: PY_FILE,
    source: PY_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${PY_FILE}:control`,
        targets: [pyM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'assign-after-typed-param',
        callerId: `Function:${PY_FILE}:assign_after`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'call-before-assign-keeps-param',
        callerId: `Function:${PY_FILE}:call_before`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'control-loop',
        callerId: `Function:${PY_FILE}:control_loop`,
        targets: [pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'for-loop-rebinding',
        callerId: `Function:${PY_FILE}:loop_rebind`,
        targets: [pyM('Address.before'), pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // Wants PUser.save.
        name: 'control-with',
        callerId: `Function:${PY_FILE}:control_with`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'known-gap',
        reason: 'with-as targets are untyped even without shadowing',
      },
      {
        // Wants PUser.save. The parameter's type does not leak; the call is untyped.
        name: 'with-as-rebinding',
        callerId: `Function:${PY_FILE}:with_as`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'known-gap',
        reason: 'with-as targets are untyped even without shadowing (control-with)',
      },
      {
        // Each call-result assignment owns the name from its own end on.
        name: 'successive-call-results',
        callerId: `Function:${PY_FILE}:reassign_calls`,
        targets: [
          pyM('Address.save'),
          `Function:${PY_FILE}:make_address`,
          `Function:${PY_FILE}:make_user`,
          pyM('PUser.before'),
        ],
        status: 'resolves',
      },
      {
        // A rebinding in one arm does not reach the sibling arm.
        name: 'branch-else-keeps-param',
        callerId: `Function:${PY_FILE}:branch`,
        targets: [pyM('Address.after'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-loop-else-keeps-param',
        callerId: `Function:${PY_FILE}:branch_loop`,
        targets: [pyM('Address.after'), pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-call-result-else-keeps-param',
        callerId: `Function:${PY_FILE}:branch_call`,
        targets: [pyM('Address.after'), `Function:${PY_FILE}:make_user`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-member-call-result',
        callerId: `Function:${PY_FILE}:branch_member_call`,
        targets: [pyM('Address.after'), pyM('Factory.make'), pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // After the join either arm may have run, so the name has neither
        // type there: a rebinding that not every arm makes continues untyped.
        name: 'branch-join-drops-one-arm-rebinding',
        callerId: `Function:${PY_FILE}:branch_join`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The inner else keeps the parameter, and the inner join is untyped.
        name: 'nested-branch-else-keeps-param',
        callerId: `Function:${PY_FILE}:branch_nested`,
        targets: [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // An `if` without `else` may not run: no type after it.
        name: 'if-without-else-join-untyped',
        callerId: `Function:${PY_FILE}:branch_if_only`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // Every arm of an exhaustive branch rebinds the same way: the type holds.
        name: 'branch-join-every-arm-same-type',
        callerId: `Function:${PY_FILE}:branch_both`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-join-arms-differ-untyped',
        callerId: `Function:${PY_FILE}:branch_both_differ`,
        targets: [`Class:${PY_FILE}:Address`, `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // Only an arm's last binding of the name counts.
        name: 'branch-join-arm-rebound-untyped',
        callerId: `Function:${PY_FILE}:branch_both_rebound`,
        targets: [`Class:${PY_FILE}:Address`, `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A call result does not refill the untyped span after the join.
        name: 'branch-join-call-result-untyped',
        callerId: `Function:${PY_FILE}:branch_call_join`,
        targets: [pyM('Address.before'), `Function:${PY_FILE}:make_user`],
        status: 'resolves',
      },
      {
        name: 'match-wildcard-every-case-same-type',
        callerId: `Function:${PY_FILE}:match_both`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // The try body can finish without any handler.
        name: 'finally-after-except-rebinding-untyped',
        callerId: `Function:${PY_FILE}:except_finally`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // Several `except*` handlers can run for one group: a later one may
        // follow the rebinding, so it reads neither type. The `else` runs
        // after no handler and keeps the parameter.
        name: 'except-group-later-handler-untyped',
        callerId: `Function:${PY_FILE}:except_group`,
        targets: [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A rebinding in the first of three handlers: the later two read
        // neither PUser.save nor Address.save; the `else` keeps the parameter.
        name: 'except-group-first-of-three-later-handlers-untyped',
        callerId: `Function:${PY_FILE}:except_group_first_of_three`,
        targets: [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A rebinding in the middle handler: the first still reads the
        // parameter, the last reads neither type, the `else` keeps the parameter.
        name: 'except-group-middle-of-three-later-handler-untyped',
        callerId: `Function:${PY_FILE}:except_group_middle_of_three`,
        targets: [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'match-case-keeps-param',
        callerId: `Function:${PY_FILE}:branch_match`,
        targets: [pyM('Address.after'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'except-arm-keeps-param',
        callerId: `Function:${PY_FILE}:branch_except`,
        targets: [
          pyM('Address.after'),
          pyM('Address.before'),
          `Class:${PY_FILE}:PUser`,
          pyM('PUser.save'),
        ],
        status: 'resolves',
      },
      {
        // The try body can raise before its rebinding: a handler reads neither type.
        name: 'try-body-rebinding-untyped-in-handler',
        callerId: `Function:${PY_FILE}:try_body_except`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The `else` runs only after the whole try body.
        name: 'try-body-rebinding-typed-in-else',
        callerId: `Function:${PY_FILE}:try_body_else`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // A handler that finishes normally joins after the try.
        name: 'try-body-rebinding-untyped-after-handler-join',
        callerId: `Function:${PY_FILE}:try_body_join`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'try-body-rebinding-typed-after-returning-handler',
        callerId: `Function:${PY_FILE}:try_body_handler_returns`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // `finally` also runs after a partial body; past it, only a completed body.
        name: 'try-body-rebinding-untyped-in-finally',
        callerId: `Function:${PY_FILE}:try_body_finally`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // `finally` runs after the `return`, and after a body that raised first.
        name: 'returning-try-body-untyped-in-finally',
        callerId: `Function:${PY_FILE}:try_body_returns_finally`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The `return` passes the `finally` and leaves the function: past the
        // `if`, only the parameter.
        name: 'returning-try-body-keeps-param-after-enclosing-join',
        callerId: `Function:${PY_FILE}:try_body_returns_in_arm`,
        targets: [pyM('Address.save'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // No handler finishes normally: the `break` lands only after the loop.
        name: 'breaking-try-body-keeps-param-in-loop-body',
        callerId: `Function:${PY_FILE}:try_body_breaks_in_arm`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // If `l.after()` raises, the handler's `break` takes the rebinding
        // past the loop: untyped after it.
        name: 'returning-try-body-untyped-after-loop-through-breaking-handler',
        callerId: `Function:${PY_FILE}:try_body_returns_handler_breaks`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // The handler's `continue` runs the loop again with the rebinding:
        // untyped at the top of the body and after the loop.
        name: 'returning-try-body-untyped-in-loop-through-continuing-handler',
        callerId: `Function:${PY_FILE}:try_body_returns_handler_continues`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // The body's `break` and the handler's `continue` both carry the
        // rebinding on: untyped at the top of the body and after the loop.
        name: 'breaking-try-body-untyped-in-loop-through-continuing-handler',
        callerId: `Function:${PY_FILE}:try_body_breaks_handler_continues`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // A `break` inside the handler, not at its end, still carries the
        // rebinding past the loop: untyped after it.
        name: 'returning-try-body-untyped-after-loop-through-nested-handler-break',
        callerId: `Function:${PY_FILE}:try_body_returns_handler_breaks_inside`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // A `continue` inside the handler runs the loop again with the
        // rebinding: untyped at the top of the body and after the loop.
        name: 'returning-try-body-untyped-in-loop-through-nested-handler-continue',
        callerId: `Function:${PY_FILE}:try_body_returns_handler_continues_inside`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // A `break` in the `finally` cancels the `return`: untyped after the loop.
        name: 'returning-try-body-untyped-after-loop-through-finally-break',
        callerId: `Function:${PY_FILE}:try_body_returns_finally_breaks`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // A handler's `break` takes the rebinding out of the loop, never round
        // it again: the parameter's type holds later in the loop body.
        name: 'handler-break-keeps-param-in-loop-body',
        callerId: `Function:${PY_FILE}:try_arm_returns_handler_may_break`,
        targets: [
          pyM('Address.before'),
          `Class:${PY_FILE}:PUser`,
          pyM('PUser.after'),
          pyM('Address.save'),
        ],
        status: 'resolves',
      },
      {
        // So does a `break` in the `finally`.
        name: 'finally-break-keeps-param-in-loop-body',
        callerId: `Function:${PY_FILE}:try_arm_returns_finally_may_break`,
        targets: [
          pyM('Address.before'),
          `Class:${PY_FILE}:PUser`,
          pyM('PUser.after'),
          pyM('Address.save'),
        ],
        status: 'resolves',
      },
      {
        // An empty iterable leaves the parameter, any other the last user:
        // untyped after the loop. (A guard such as `if not users:` would pin
        // the parameter there; that path-sensitive narrowing is not modelled.)
        name: 'loop-target-untyped-after-zero-trip-loop',
        callerId: `Function:${PY_FILE}:loop_zero_trip`,
        targets: [pyM('PUser.before')],
        status: 'resolves',
      },
      {
        name: 'for-body-rebinding-untyped-after-loop',
        callerId: `Function:${PY_FILE}:loop_body_rebind`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        name: 'while-body-rebinding-untyped-after-loop',
        callerId: `Function:${PY_FILE}:while_body_rebind`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // Every iteration returns: past the loop, it ran zero times.
        name: 'returning-loop-body-keeps-param-after-loop',
        callerId: `Function:${PY_FILE}:loop_body_returns`,
        targets: [pyM('Address.save'), `Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // The `break` skips the rest of the body and lands after the loop.
        name: 'breaking-arm-keeps-param-in-loop-body',
        callerId: `Function:${PY_FILE}:loop_arm_breaks`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // Same text `u`, different values: `u` is rebound in the arms.
        name: 'branch-join-same-alias-text-rebound-untyped',
        callerId: `Function:${PY_FILE}:join_alias_differs`,
        targets: [`Class:${PY_FILE}:Address`, `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'branch-join-same-alias-not-rebound',
        callerId: `Function:${PY_FILE}:join_alias_same`,
        targets: [pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // A returning arm never reaches the join: only the parameter does.
        name: 'returning-arm-keeps-param-after-join',
        callerId: `Function:${PY_FILE}:arm_returns`,
        targets: [pyM('Address.save'), `Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // Only the arms that reach the join must rebind it.
        name: 'returning-else-join-keeps-other-arm-type',
        callerId: `Function:${PY_FILE}:arm_else_returns`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'raising-handler-keeps-param-after-try',
        callerId: `Function:${PY_FILE}:except_arm_raises`,
        targets: [pyM('Address.before'), pyM('Address.save'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The `finally` runs after the handler's `return` and reads neither
        // type; the `return` still leaves, so past the `try` the parameter.
        name: 'returning-handler-finally-keeps-param-after-try',
        callerId: `Function:${PY_FILE}:except_arm_returns_finally`,
        targets: [pyM('Address.before'), pyM('Address.save'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The handler's `break` passes the `finally` (neither type) and leaves
        // the loop: the rest of the body and later iterations keep the parameter.
        name: 'breaking-handler-finally-keeps-param-in-loop',
        callerId: `Function:${PY_FILE}:except_arm_breaks_finally`,
        targets: [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A `raise` in an `except*` handler runs the later handlers and the
        // `finally` (neither type), then leaves: the parameter past the `try`.
        name: 'raising-except-group-handler-finally-keeps-param-after-try',
        callerId: `Function:${PY_FILE}:except_group_arm_raises_finally`,
        targets: [pyM('Address.before'), pyM('Address.save'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'returning-loop-target-keeps-param-after-loop',
        callerId: `Function:${PY_FILE}:loop_target_returns`,
        targets: [pyM('Address.save'), pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // The `finally` rebinding, not the try body's, reaches past the `try`.
        name: 'finally-rebinding-decides-after-try',
        callerId: `Function:${PY_FILE}:try_body_finally_rebinds`,
        targets: [`Class:${PY_FILE}:Address`, pyM('Address.save'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A completed body may end with either rebinding: neither types the `else` or later.
        name: 'try-body-later-arm-rebinding-untyped-after-body',
        callerId: `Function:${PY_FILE}:try_body_later_arm`,
        targets: [`Class:${PY_FILE}:Address`, `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A later iteration runs the rest of the body after the `continue`.
        name: 'continuing-arm-untyped-in-rest-of-loop-body',
        callerId: `Function:${PY_FILE}:loop_arm_continues`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'continuing-arm-untyped-in-rest-of-while-body',
        callerId: `Function:${PY_FILE}:while_arm_continues`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'nested-continuing-arm-untyped-after-each-join',
        callerId: `Function:${PY_FILE}:loop_nested_arm_continues`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A later iteration reaches `l.before()` too with PUser.
        name: 'continuing-else-arm-untyped-after-join',
        callerId: `Function:${PY_FILE}:loop_else_arm_continues`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'continuing-arm-in-try-untyped-in-rest-of-body',
        callerId: `Function:${PY_FILE}:loop_try_arm_continues`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A `break` skips the `else`: past the loop, either value.
        name: 'for-else-rebinding-untyped-after-breaking-loop',
        callerId: `Function:${PY_FILE}:for_else_after_break`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        name: 'while-else-rebinding-untyped-after-breaking-loop',
        callerId: `Function:${PY_FILE}:while_else_after_break`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // No `break`: the `else` runs whenever the loop ends.
        name: 'for-else-rebinding-typed-after-loop-without-break',
        callerId: `Function:${PY_FILE}:for_else_no_break`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // The inner loop's `break` leaves only the inner loop.
        name: 'for-else-rebinding-typed-after-inner-break',
        callerId: `Function:${PY_FILE}:for_else_inner_break`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        // `suppress` can swallow an exception raised before the rebinding.
        name: 'suppress-body-rebinding-untyped-after-with',
        callerId: `Function:${PY_FILE}:with_suppress_body`,
        targets: [`Function:${PY_FILE}:risky`, `Class:${PY_FILE}:PUser`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // If `l.after()` raises, the exception passes the `finally` and
        // `suppress` swallows it: untyped after the `with`.
        name: 'returning-try-finally-body-untyped-after-suppress',
        callerId: `Function:${PY_FILE}:try_finally_returns_in_suppress`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // So does one raised before the `return` in the `with` body itself.
        name: 'returning-suppress-body-untyped-after-with',
        callerId: `Function:${PY_FILE}:suppress_body_returns`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // The next iteration starts with the rebinding's value.
        name: 'loop-body-rebinding-untyped-before-it-in-next-iteration',
        callerId: `Function:${PY_FILE}:loop_back_edge`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'while-body-rebinding-untyped-in-condition',
        callerId: `Function:${PY_FILE}:while_condition_back_edge`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // An earlier rebinding in the same iteration still owns the name.
        name: 'loop-back-edge-keeps-earlier-rebinding',
        callerId: `Function:${PY_FILE}:loop_back_edge_earlier`,
        targets: [`Class:${PY_FILE}:Address`, pyM('Address.before'), `Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // The loop target rebinds the name at every iteration's start.
        name: 'loop-back-edge-keeps-loop-target',
        callerId: `Function:${PY_FILE}:loop_back_edge_target`,
        targets: [`Class:${PY_FILE}:Address`, pyM('PUser.before')],
        status: 'resolves',
      },
      {
        // The returning arm never reaches the next iteration.
        name: 'returning-arm-keeps-param-in-next-iteration',
        callerId: `Function:${PY_FILE}:loop_back_edge_returns`,
        targets: [pyM('Address.before'), `Class:${PY_FILE}:PUser`, pyM('PUser.after')],
        status: 'resolves',
      },
      {
        // After the join the parameter's name stays local: untyped, never the
        // module-level `gx`.
        name: 'untyped-join-owns-name-over-module-global',
        callerId: `Function:${PY_FILE}:untyped_owner`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'untyped-loop-owns-name-over-module-global',
        callerId: `Function:${PY_FILE}:untyped_loop_owner`,
        targets: [],
        status: 'resolves',
      },
      {
        // A method named `suppress` is an ordinary context manager.
        name: 'method-named-suppress-keeps-rebinding-after-with',
        callerId: `Function:${PY_FILE}:with_method_suppress`,
        targets: [pyM('Manager.suppress'), `Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
      {
        name: 'contextlib-alias-suppress-body-rebinding-untyped-after-with',
        callerId: `Function:${PY_FILE}:with_module_alias_suppress`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        name: 'aliased-suppress-body-rebinding-untyped-after-with',
        callerId: `Function:${PY_FILE}:with_aliased_suppress`,
        targets: [`Class:${PY_FILE}:PUser`],
        status: 'resolves',
      },
      {
        // A loop target rebinds the imported `suppress`: an ordinary context manager.
        name: 'loop-target-named-suppress-keeps-rebinding-after-with',
        callerId: `Function:${PY_FILE}:with_loop_target_suppress`,
        targets: [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'php',
    file: PHP_FILE,
    source: PHP_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${PHP_FILE}:control`,
        targets: [phpM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'assign-after-hinted-param',
        callerId: `Function:${PHP_FILE}:assignAfter`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'call-before-assign-keeps-param',
        callerId: `Function:${PHP_FILE}:callBefore`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'control-loop',
        callerId: `Function:${PHP_FILE}:controlLoop`,
        targets: [phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'foreach-rebinding',
        callerId: `Function:${PHP_FILE}:loopRebind`,
        targets: [phpM('Address.before'), phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // A call-result assignment after the loop owns the name again.
        name: 'foreach-then-call-result',
        callerId: `Function:${PHP_FILE}:loopThenCall`,
        targets: [phpM('HErr.save'), `Function:${PHP_FILE}:makeErr`, phpM('HUser.before')],
        status: 'resolves',
      },
      {
        // Wants HErr.save.
        name: 'control-catch',
        callerId: `Function:${PHP_FILE}:controlCatch`,
        targets: [],
        status: 'known-gap',
        reason: 'catch bindings are untyped even without shadowing',
      },
      {
        // Wants HErr.save; the parameter's type leaks into the catch block.
        name: 'catch-rebinding',
        callerId: `Function:${PHP_FILE}:catchRebind`,
        targets: [phpM('Address.after'), phpM('Address.before'), phpM('Address.save')],
        status: 'known-gap',
        reason: 'catch bindings are untyped, so the parameter still owns the name',
      },
      {
        // A rebinding in one arm does not reach the sibling arm.
        name: 'branch-else-keeps-param',
        callerId: `Function:${PHP_FILE}:branch`,
        targets: [phpM('Address.after'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-call-result-else-keeps-param',
        callerId: `Function:${PHP_FILE}:branchCall`,
        targets: [phpM('Address.after'), phpM('HErr.save'), `Function:${PHP_FILE}:makeErr`],
        status: 'resolves',
      },
      {
        // After the join either arm may have run, so the name has no type.
        name: 'branch-join-untyped',
        callerId: `Function:${PHP_FILE}:branchJoin`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'else-if-keeps-param',
        callerId: `Function:${PHP_FILE}:branchElseIf`,
        targets: [phpM('Address.after'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'branch-foreach-else-keeps-param',
        callerId: `Function:${PHP_FILE}:branchLoop`,
        targets: [phpM('Address.after'), phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'catch-arm-keeps-param',
        callerId: `Function:${PHP_FILE}:branchCatch`,
        targets: [
          phpM('Address.after'),
          phpM('Address.before'),
          `Class:${PHP_FILE}:HUser`,
          phpM('HUser.save'),
        ],
        status: 'resolves',
      },
      {
        // The element type is unknown, but the parameter's type must not leak.
        name: 'untyped-foreach-hides-param',
        callerId: `Function:${PHP_FILE}:untypedForeach`,
        targets: [],
        status: 'resolves',
      },
      {
        // The last catch confines its rebinding too; after the try it is untyped.
        name: 'last-catch-then-after-try-untyped',
        callerId: `Function:${PHP_FILE}:lastCatch`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // `finally` runs whether or not the catch did: untyped there.
        name: 'catch-then-finally-untyped',
        callerId: `Function:${PHP_FILE}:catchFinally`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'if-without-else-join-untyped',
        callerId: `Function:${PHP_FILE}:oneArm`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'else-arm-join-untyped',
        callerId: `Function:${PHP_FILE}:elseArm`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'call-result-join-untyped',
        callerId: `Function:${PHP_FILE}:oneArmCall`,
        targets: [`Function:${PHP_FILE}:makeErr`],
        status: 'resolves',
      },
      {
        // Every arm of an `if`/`else` constructs the same class: kept after the join.
        name: 'exhaustive-same-class-join-keeps-type',
        callerId: `Function:${PHP_FILE}:joinSameClass`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'exhaustive-other-class-join-untyped',
        callerId: `Function:${PHP_FILE}:joinOtherClass`,
        targets: [`Class:${PHP_FILE}:HErr`, `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // No `else`: the parameter still holds when neither arm runs.
        name: 'elseif-without-else-join-untyped',
        callerId: `Function:${PHP_FILE}:joinNoElse`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // An arm that unsets the name after constructing into it does not end
        // with that construction: the name is undefined on that path.
        name: 'exhaustive-join-unset-arm-untyped',
        callerId: `Function:${PHP_FILE}:joinUnset`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // The loop can run zero times: element type inside, untyped after it.
        name: 'foreach-rebind-then-after-untyped',
        callerId: `Function:${PHP_FILE}:loopAfter`,
        targets: [phpM('HUser.before')],
        status: 'resolves',
      },
      {
        name: 'foreach-by-ref-rebind-then-after-untyped',
        callerId: `Function:${PHP_FILE}:loopRefAfter`,
        targets: [phpM('HUser.before')],
        status: 'resolves',
      },
      {
        name: 'foreach-key-value-rebind-then-after-untyped',
        callerId: `Function:${PHP_FILE}:loopPairAfter`,
        targets: [phpM('HUser.before')],
        status: 'resolves',
      },
      {
        name: 'untyped-foreach-then-after-untyped',
        callerId: `Function:${PHP_FILE}:untypedLoopAfter`,
        targets: [],
        status: 'resolves',
      },
      {
        // A rebinding in the loop body is confined the same way.
        name: 'foreach-body-assign-then-after-untyped',
        callerId: `Function:${PHP_FILE}:loopAssignAfter`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // The try body can throw before its rebinding: untyped in the catch.
        name: 'try-body-rebind-then-catch-untyped',
        callerId: `Function:${PHP_FILE}:tryRebindCatch`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.before'), `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'try-body-rebind-then-finally-untyped',
        callerId: `Function:${PHP_FILE}:tryRebindFinally`,
        targets: [`Class:${PHP_FILE}:HUser`, `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        // Every catch returns: only a completed try body reaches the code after it.
        name: 'try-body-rebind-catch-returns-keeps-type',
        callerId: `Function:${PHP_FILE}:tryRebindCatchReturns`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save'), `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'try-body-rebind-catch-falls-through-untyped',
        callerId: `Function:${PHP_FILE}:tryRebindCatchFalls`,
        targets: [`Class:${PHP_FILE}:HUser`, `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        // The loop can run zero times: untyped after it, even when the body breaks.
        name: 'while-break-then-after-untyped',
        callerId: `Function:${PHP_FILE}:whileBreak`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.before')],
        status: 'resolves',
      },
      {
        name: 'for-body-rebind-then-after-untyped',
        callerId: `Function:${PHP_FILE}:forRebind`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.before')],
        status: 'resolves',
      },
      {
        // A `do` body runs at least once.
        name: 'do-body-rebind-keeps-type',
        callerId: `Function:${PHP_FILE}:doRebind`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'do-continue-before-rebind-untyped',
        callerId: `Function:${PHP_FILE}:doSkip`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // An arm that returns never reaches the join: only the parameter does.
        name: 'returning-arm-keeps-param-after-join',
        callerId: `Function:${PHP_FILE}:armReturns`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`, phpM('HUser.before')],
        status: 'resolves',
      },
      {
        name: 'throwing-arm-keeps-param-after-join',
        callerId: `Function:${PHP_FILE}:armThrows`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HErr`, `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'exhaustive-join-returning-else-keeps-type',
        callerId: `Function:${PHP_FILE}:joinElseReturns`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'foreach-body-returns-keeps-param-after-loop',
        callerId: `Function:${PHP_FILE}:loopReturns`,
        targets: [phpM('Address.save'), phpM('HUser.before')],
        status: 'resolves',
      },
      {
        // A returning arm still runs the enclosing `finally`.
        name: 'returning-arm-then-finally-untyped',
        callerId: `Function:${PHP_FILE}:armReturnsFinally`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'throwing-arm-then-catch-untyped',
        callerId: `Function:${PHP_FILE}:armThrowsCaught`,
        targets: [`Class:${PHP_FILE}:HErr`, `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // A write inside an uncalled closure is not the arm's last write.
        name: 'closure-write-does-not-end-arm',
        callerId: `Function:${PHP_FILE}:closureWrite`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        name: 'arrow-function-write-does-not-end-arm',
        callerId: `Function:${PHP_FILE}:arrowWrite`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // A returning handler still runs `finally`; only the code after the try is spared.
        name: 'returning-catch-then-finally-untyped-after-keeps-param',
        callerId: `Function:${PHP_FILE}:catchReturnsFinally`,
        targets: [phpM('Address.after'), phpM('Address.before'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'returning-colon-block-arm-keeps-param',
        callerId: `Function:${PHP_FILE}:altSyntaxReturns`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'arm-ending-on-every-path-keeps-param',
        callerId: `Function:${PHP_FILE}:armEndsEveryPath`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HErr`, `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // `break` leaves the loop with the rebinding: untyped after it.
        name: 'breaking-arm-then-after-loop-untyped',
        callerId: `Function:${PHP_FILE}:armBreaksLoop`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // `break` skips the rest of the body: the use after the arm sees the parameter.
        name: 'breaking-arm-skips-use-in-loop-body',
        callerId: `Function:${PHP_FILE}:armBreaksBeforeUse`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // `continue` runs the next iteration: the use later in the body can
        // see the rebinding there, so it stays untyped.
        name: 'continuing-arm-leaves-use-in-loop-body-untyped',
        callerId: `Function:${PHP_FILE}:armContinuesBeforeUse`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // `break` out of a `do` skips the body's use; after the loop it is untyped.
        name: 'breaking-arm-in-do-untyped-after-loop',
        callerId: `Function:${PHP_FILE}:armBreaksDo`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // The try body's last write is what a completed body leaves.
        name: 'try-body-last-write-keeps-type-after-try',
        callerId: `Function:${PHP_FILE}:tryOverwritten`,
        targets: [
          `Class:${PHP_FILE}:HErr`,
          `Class:${PHP_FILE}:HUser`,
          phpM('HUser.save'),
          `Function:${PHP_FILE}:risky`,
        ],
        status: 'resolves',
      },
      {
        name: 'foreach-this-property-element-type',
        callerId: `Method:${PHP_FILE}:UserTeam.own#1`,
        targets: [phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // Another object's property: the enclosing class's `members` says nothing.
        name: 'foreach-other-object-property-unknown',
        callerId: `Method:${PHP_FILE}:UserTeam.other#2`,
        targets: [],
        status: 'resolves',
      },
      {
        // The `break` leaves only the inner `switch`: the arm still returns.
        name: 'returning-arm-with-switch-break-keeps-param',
        callerId: `Function:${PHP_FILE}:armSwitchBreakReturns`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`, `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'returning-arm-with-loop-break-keeps-param',
        callerId: `Function:${PHP_FILE}:armLoopBreakReturns`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // A jump that leaves only an inner `switch` or loop cannot skip the write.
        name: 'do-inner-switch-break-keeps-type',
        callerId: `Function:${PHP_FILE}:doSwitchBreak`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save'), `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'do-inner-loop-continue-keeps-type',
        callerId: `Function:${PHP_FILE}:doInnerContinue`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // `break 2` leaves the `do` too, so the write may not run.
        name: 'do-break-two-before-rebind-untyped',
        callerId: `Function:${PHP_FILE}:doBreakOuter`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // Only a completed body reaches the code after the try, and it leaves
        // the rebinding however deep in the body it sits.
        name: 'try-body-nested-try-rebind-keeps-type-after-try',
        callerId: `Function:${PHP_FILE}:tryNestedFinally`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save'), `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'try-body-exhaustive-if-keeps-type-after-try',
        callerId: `Function:${PHP_FILE}:tryIfElseBody`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.save'), `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        // Nothing in the body runs after its last statement: a handler sees the parameter.
        name: 'try-body-last-statement-rebind-catch-keeps-param',
        callerId: `Function:${PHP_FILE}:tryTailCatch`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`, `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        name: 'try-body-last-statement-rebind-finally-untyped',
        callerId: `Function:${PHP_FILE}:tryTailThenFinally`,
        targets: [phpM('Address.before'), `Class:${PHP_FILE}:HUser`, `Function:${PHP_FILE}:risky`],
        status: 'resolves',
      },
      {
        // A `finally` write decides the name after the try.
        name: 'finally-write-owns-name-after-try',
        callerId: `Function:${PHP_FILE}:tryFinallyWrites`,
        targets: [
          `Class:${PHP_FILE}:HErr`,
          `Class:${PHP_FILE}:HUser`,
          phpM('HErr.save'),
          `Function:${PHP_FILE}:risky`,
        ],
        status: 'resolves',
      },
      {
        name: 'finally-conditional-write-untyped-after-try',
        callerId: `Function:${PHP_FILE}:tryFinallyMayWrite`,
        targets: [
          `Class:${PHP_FILE}:HErr`,
          `Class:${PHP_FILE}:HUser`,
          `Function:${PHP_FILE}:risky`,
        ],
        status: 'resolves',
      },
      {
        // No case may match: after the `switch` the parameter may still hold.
        name: 'switch-case-rebind-then-after-untyped',
        callerId: `Function:${PHP_FILE}:switchCaseNoMatch`,
        targets: [`Class:${PHP_FILE}:HUser`, phpM('HUser.before')],
        status: 'resolves',
      },
      {
        // A later case is entered directly or by falling through.
        name: 'switch-case-rebind-then-later-case-untyped',
        callerId: `Function:${PHP_FILE}:switchCaseFallsInto`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'switch-returning-case-keeps-param-after',
        callerId: `Function:${PHP_FILE}:switchCaseReturns`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // A later case can be entered directly: after a case that breaks, it
        // reads the parameter. After the switch, either one holds.
        name: 'switch-breaking-case-keeps-param-in-later-case',
        callerId: `Function:${PHP_FILE}:switchCaseBreaks`,
        targets: [phpM('Address.save'), `Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        // `$this->members` is the property, not a parameter spelled `$members`.
        name: 'foreach-this-property-not-same-named-param',
        callerId: `Method:${PHP_FILE}:UserTeam.ownParamCollision#2`,
        targets: [phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // A promoted constructor parameter is the property: its tag types it.
        name: 'foreach-this-promoted-param-element-type',
        callerId: `Method:${PHP_FILE}:PromotedTeam.__construct#2`,
        targets: [phpM('HUser.save')],
        status: 'resolves',
      },
      {
        // A closure binds the method's `$this`.
        name: 'closure-reads-method-this',
        callerId: `Function:${PHP_FILE}:StaticHost.viaClosure.$f@100:33`,
        targets: [phpM('StaticHost.save')],
        status: 'resolves',
      },
      {
        // An untyped span still owns the name: never the file-level `$gx`.
        name: 'untyped-join-owns-name-over-file-global',
        callerId: `Function:${PHP_FILE}:untypedOwner`,
        targets: [`Class:${PHP_FILE}:HUser`],
        status: 'resolves',
      },
      {
        name: 'untyped-foreach-owns-name-over-file-global',
        callerId: `Function:${PHP_FILE}:untypedForeachOwner`,
        targets: [],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'kotlin',
    file: KT_FILE,
    source: KT_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${KT_FILE}:control`,
        targets: [ktM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'annotated-local',
        callerId: `Function:${KT_FILE}:annotatedLocal`,
        targets: [ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        name: 'inferred-local',
        callerId: `Function:${KT_FILE}:inferredLocal`,
        targets: [ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // The inner block's local is confined to the block (@type-binding.extent).
        name: 'partial-inner-block',
        callerId: `Function:${KT_FILE}:partial`,
        targets: [ktM('Address.after'), ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // A `do` body's own local is in scope in the trailing `while` condition.
        name: 'do-while-condition-sees-body-local',
        callerId: `Function:${KT_FILE}:doWhileLocal`,
        targets: [ktM('KUserLoop.body'), ktM('KUserLoop.check')],
        status: 'resolves',
      },
      {
        // ...but not after the loop, where the parameter owns the name again.
        name: 'do-while-condition-shadows-param',
        callerId: `Function:${KT_FILE}:doWhileShadow`,
        targets: [ktM('KAddressLoop.after'), ktM('KUserLoop.body'), ktM('KUserLoop.check')],
        status: 'resolves',
      },
      {
        // A local of a block nested in the `do` body ends with that block.
        name: 'do-while-nested-block-local-stays-in-block',
        callerId: `Function:${KT_FILE}:doWhileNested`,
        targets: [ktM('KAddressLoop.check'), ktM('KUserLoop.body')],
        status: 'resolves',
      },
      {
        // An alias reads the declaration in effect where it is written: the
        // block's local inside the block, the parameter after it.
        name: 'alias-after-block-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterBlock`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias of a parameter takes the parameter's type.
        name: 'alias-control',
        callerId: `Function:${KT_FILE}:aliasControl`,
        targets: [ktM('Address.after')],
        status: 'resolves',
      },
      {
        // A lambda's local is not in effect after it.
        name: 'alias-after-lambda-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterLambda`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias reads the loop variable, as a direct `l.after()` does.
        name: 'alias-of-loop-variable',
        callerId: `Function:${KT_FILE}:aliasLoopVariable`,
        targets: [ktM('KUser.after')],
        status: 'resolves',
      },
      {
        name: 'alias-of-lambda-parameter',
        callerId: `Function:${KT_FILE}:aliasLambdaParameter`,
        targets: [ktM('KUser.after')],
        status: 'resolves',
      },
      {
        // The inner local has no known type, but it still hides the outer one.
        name: 'alias-of-untyped-local',
        callerId: `Function:${KT_FILE}:aliasUntypedLocal`,
        targets: [],
        status: 'resolves',
      },
      {
        // `Exception` has no `after`: the catch parameter hides the outer local.
        name: 'alias-of-catch-parameter',
        callerId: `Function:${KT_FILE}:aliasCatchParameter`,
        targets: [],
        status: 'resolves',
      },
      {
        name: 'catch-parameter-hides-local',
        callerId: `Function:${KT_FILE}:catchParameterHidesLocal`,
        targets: [],
        status: 'resolves',
      },
      {
        // The catch parameter types its block only; the parameter owns `l` after it.
        name: 'catch-parameter-shadows-param-in-block',
        callerId: `Function:${KT_FILE}:catchParameterTyped`,
        targets: [ktM('Address.save'), ktM('KErr.after')],
        status: 'resolves',
      },
      {
        // After the loop the outer local is in effect again for an alias.
        name: 'alias-after-loop-reads-local',
        callerId: `Function:${KT_FILE}:aliasAfterLoopReadsLocal`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'swift',
    file: SWIFT_FILE,
    source: SWIFT_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${SWIFT_FILE}:control`,
        targets: [swiftM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'let-after-param',
        callerId: `Function:${SWIFT_FILE}:shAddr`,
        targets: [`Class:${SWIFT_FILE}:User`, swiftM('User.save')],
        status: 'resolves',
      },
      {
        name: 'call-before-let-keeps-param',
        callerId: `Function:${SWIFT_FILE}:shBefore`,
        targets: [swiftM('Address.before'), `Class:${SWIFT_FILE}:User`, swiftM('User.save')],
        status: 'resolves',
      },
      {
        // The inner block's local is confined to the block (@type-binding.extent).
        name: 'partial-inner-block',
        callerId: `Function:${SWIFT_FILE}:partial`,
        targets: [
          swiftM('Address.after'),
          swiftM('Address.before'),
          `Class:${SWIFT_FILE}:User`,
          swiftM('User.save'),
        ],
        status: 'resolves',
      },
      {
        // The guard is its block's only statement: its else branch still
        // reads the parameter.
        name: 'sole-statement-guard',
        callerId: `Function:${SWIFT_FILE}:guardSole`,
        targets: [swiftM('Address.after'), `Function:${SWIFT_FILE}:findUser`],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'typescript',
    file: TS_FILE,
    source: TS_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${TS_FILE}:control`,
        targets: [tsM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'inner-block-const',
        callerId: `Function:${TS_FILE}:innerBlock`,
        targets: [`Class:${TS_FILE}:User`, tsM('User.save')],
        status: 'resolves',
      },
      {
        name: 'for-of-rebinding',
        callerId: `Function:${TS_FILE}:forOf`,
        targets: [tsM('Address.after'), tsM('Address.before'), tsM('User.save')],
        status: 'resolves',
      },
      {
        name: 'partial-inner-block',
        callerId: `Function:${TS_FILE}:partial`,
        targets: [
          tsM('Address.after'),
          tsM('Address.before'),
          `Class:${TS_FILE}:User`,
          tsM('User.save'),
        ],
        status: 'resolves',
      },
      // A `var` or a write assigns the destructured parameter, which keeps the
      // type its pattern declares (tsc: Address.save / Address.after). Neither
      // may type it with the assigned User.
      {
        name: 'destructured-param-var-keeps-declared-type',
        callerId: `Function:${TS_FILE}:destructuredVar`,
        targets: [`Class:${TS_FILE}:User`],
        status: 'known-gap',
        reason: 'destructured parameter types are not read; should reach Address.save',
      },
      {
        name: 'destructured-param-write-keeps-declared-type',
        callerId: `Function:${TS_FILE}:destructuredWrite`,
        targets: [`Class:${TS_FILE}:User`],
        status: 'known-gap',
        reason: 'destructured parameter types are not read; should reach Address.save/after',
      },
    ],
  },
  {
    language: 'rust',
    file: RS_FILE,
    source: RS_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${RS_FILE}:control`,
        targets: [rsM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'let-after-param',
        callerId: `Function:${RS_FILE}:let_after`,
        targets: [rsM('User.new'), rsM('User.save')],
        status: 'resolves',
      },
      {
        name: 'call-before-let-keeps-param',
        callerId: `Function:${RS_FILE}:call_before`,
        targets: [rsM('Address.before'), rsM('User.new'), rsM('User.save')],
        status: 'resolves',
      },
      {
        name: 'for-rebinding',
        callerId: `Function:${RS_FILE}:for_loop`,
        targets: [rsM('Address.after'), rsM('Address.before'), rsM('User.save')],
        status: 'resolves',
      },
      {
        name: 'partial-inner-block',
        callerId: `Function:${RS_FILE}:partial`,
        targets: [rsM('Address.after'), rsM('Address.before'), rsM('User.new'), rsM('User.save')],
        status: 'resolves',
      },
    ],
  },
  {
    language: 'cpp',
    file: CPP_FILE,
    source: CPP_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${CPP_FILE}:control#1~Address`,
        targets: [cppM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'partial-inner-block',
        callerId: `Function:${CPP_FILE}:partial#2~Address,bool`,
        targets: [cppM('Address.after'), cppM('Address.before'), cppM('User.save')],
        status: 'resolves',
      },
    ],
  },
];

describe('parameter-name shadowing across languages (#4483)', () => {
  const results = new Map<string, PipelineResult>();

  /**
   * Only the optional grammars (Kotlin, Swift) skip their rows when not
   * installed; a required grammar that fails to load fails its rows.
   */
  const OPTIONAL = new Set<string>([SupportedLanguages.Kotlin, SupportedLanguages.Swift]);
  const skipped = (testCase: LanguageCase): boolean =>
    OPTIONAL.has(testCase.language) &&
    optionalGrammarGate(testCase.language as SupportedLanguages).skip;

  beforeAll(async () => {
    for (const testCase of CASES) {
      if (skipped(testCase)) continue;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gn-shadow-${testCase.language}-`));
      try {
        writeFixtureRepo(dir, { [testCase.file]: testCase.source });
        results.set(
          testCase.language,
          await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true }),
        );
      } finally {
        cleanupTempDirSync(dir);
      }
    }
  }, 600000);

  /** Distinct CALLS target ids emitted by one exact caller, sorted. */
  function callTargets(language: string, callerId: string): string[] {
    const result = results.get(language);
    if (result === undefined) throw new Error(`no pipeline result for ${language}`);
    return [
      ...new Set(
        getRelationships(result, 'CALLS')
          .filter((edge) => edge.rel.sourceId === callerId)
          .map((edge) => edge.rel.targetId),
      ),
    ].sort();
  }

  for (const testCase of CASES) {
    describe.skipIf(skipped(testCase))(testCase.language, () => {
      // A missing caller would turn every row into a vacuous empty comparison.
      it('every row has a live caller node', () => {
        const result = results.get(testCase.language)!;
        const found = Object.fromEntries(
          testCase.rows.map((row) => [row.name, result.graph.getNode(row.callerId) !== undefined]),
        );
        expect(found).toEqual(Object.fromEntries(testCase.rows.map((row) => [row.name, true])));
      });

      for (const row of testCase.rows) {
        const label = row.status === 'resolves' ? 'resolves' : `KNOWN GAP (${row.reason})`;
        it(`${row.name}: ${label}`, () => {
          expect(callTargets(testCase.language, row.callerId)).toEqual([...row.targets].sort());
        });
      }
    });
  }
});
