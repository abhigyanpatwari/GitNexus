import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useDirectoryFixture } from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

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

const PY_FILE = 'app.py';
const pyM = (name: string) => `Method:${PY_FILE}:${name}#0`;

function expectedCalls(
  name: string,
  caller: string,
  targets: readonly string[],
  reason?: string,
): Row {
  const callerId = `Function:${PY_FILE}:${caller}`;
  if (reason) return { name, callerId, targets, status: 'known-gap', reason };
  return { name, callerId, targets, status: 'resolves' };
}

// CPython pins each reachable site. Keep the exact graph targets for each
// caller too, including paths on which a unique receiver cannot be proven.
const rows: readonly Row[] = [
  expectedCalls('control', 'control', [pyM('Address.save')]),
  expectedCalls('assign-after-typed-param', 'assign_after', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('call-before-assign-keeps-param', 'call_before', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('control-loop', 'control_loop', [pyM('PUser.save')]),
  expectedCalls('for-loop-rebinding', 'loop_rebind', [pyM('Address.before'), pyM('PUser.save')]),
  // Wants PUser.save.
  expectedCalls(
    'control-with',
    'control_with',
    [`Class:${PY_FILE}:PUser`],
    'with-as targets are untyped even without shadowing',
  ),
  // Wants PUser.save. The parameter's type does not leak; the call is untyped.
  expectedCalls(
    'with-as-rebinding',
    'with_as',
    [pyM('Address.before'), `Class:${PY_FILE}:PUser`],
    'with-as targets are untyped even without shadowing (control-with)',
  ),
  // Each call-result assignment owns the name from its own end on.
  expectedCalls('successive-call-results', 'reassign_calls', [
    pyM('Address.save'),
    `Function:${PY_FILE}:make_address`,
    `Function:${PY_FILE}:make_user`,
    pyM('PUser.before'),
  ]),
  // A rebinding in one arm does not reach the sibling arm.
  expectedCalls('branch-else-keeps-param', 'branch', [
    pyM('Address.after'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('branch-loop-else-keeps-param', 'branch_loop', [
    pyM('Address.after'),
    pyM('PUser.save'),
  ]),
  expectedCalls('branch-call-result-else-keeps-param', 'branch_call', [
    pyM('Address.after'),
    `Function:${PY_FILE}:make_user`,
    pyM('PUser.save'),
  ]),
  expectedCalls('branch-member-call-result', 'branch_member_call', [
    pyM('Address.after'),
    pyM('Factory.make'),
    pyM('PUser.save'),
  ]),
  // After the join either arm may have run, so the name has neither
  // type there: a rebinding that not every arm makes continues untyped.
  expectedCalls('branch-join-drops-one-arm-rebinding', 'branch_join', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // The inner else keeps the parameter, and the inner join is untyped.
  expectedCalls('nested-branch-else-keeps-param', 'branch_nested', [
    pyM('Address.after'),
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // An `if` without `else` may not run: no type after it.
  expectedCalls('if-without-else-join-untyped', 'branch_if_only', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // Every arm of an exhaustive branch rebinds the same way: the type holds.
  expectedCalls('branch-join-every-arm-same-type', 'branch_both', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('branch-join-arms-differ-untyped', 'branch_both_differ', [
    `Class:${PY_FILE}:Address`,
    `Class:${PY_FILE}:PUser`,
  ]),
  // Only an arm's last binding of the name counts.
  expectedCalls('branch-join-arm-rebound-untyped', 'branch_both_rebound', [
    `Class:${PY_FILE}:Address`,
    `Class:${PY_FILE}:PUser`,
  ]),
  // A call result does not refill the untyped span after the join.
  expectedCalls('branch-join-call-result-untyped', 'branch_call_join', [
    pyM('Address.before'),
    `Function:${PY_FILE}:make_user`,
  ]),
  expectedCalls('match-wildcard-every-case-same-type', 'match_both', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // The try body can finish without any handler.
  expectedCalls('finally-after-except-rebinding-untyped', 'except_finally', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // Several `except*` handlers can run for one group: a later one may
  // follow the rebinding, so it reads neither type. The `else` runs
  // after no handler and keeps the parameter.
  expectedCalls('except-group-later-handler-untyped', 'except_group', [
    pyM('Address.after'),
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // A rebinding in the first of three handlers: the later two read
  // neither PUser.save nor Address.save; the `else` keeps the parameter.
  expectedCalls(
    'except-group-first-of-three-later-handlers-untyped',
    'except_group_first_of_three',
    [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
  ),
  // A rebinding in the middle handler: the first still reads the
  // parameter, the last reads neither type, the `else` keeps the parameter.
  expectedCalls(
    'except-group-middle-of-three-later-handler-untyped',
    'except_group_middle_of_three',
    [pyM('Address.after'), pyM('Address.before'), `Class:${PY_FILE}:PUser`],
  ),
  expectedCalls('match-case-keeps-param', 'branch_match', [
    pyM('Address.after'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('except-arm-keeps-param', 'branch_except', [
    pyM('Address.after'),
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // The try body can raise before its rebinding: a handler reads neither type.
  expectedCalls('try-body-rebinding-untyped-in-handler', 'try_body_except', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // The `else` runs only after the whole try body.
  expectedCalls('try-body-rebinding-typed-in-else', 'try_body_else', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // A handler that finishes normally joins after the try.
  expectedCalls('try-body-rebinding-untyped-after-handler-join', 'try_body_join', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('try-body-rebinding-typed-after-returning-handler', 'try_body_handler_returns', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // `finally` also runs after a partial body; past it, only a completed body.
  expectedCalls('try-body-rebinding-untyped-in-finally', 'try_body_finally', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // `finally` runs after the `return`, and after a body that raised first.
  expectedCalls('returning-try-body-untyped-in-finally', 'try_body_returns_finally', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // The `return` passes the `finally` and leaves the function: past the
  // `if`, only the parameter.
  expectedCalls('returning-try-body-keeps-param-after-enclosing-join', 'try_body_returns_in_arm', [
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // No handler finishes normally: the `break` lands only after the loop.
  expectedCalls('breaking-try-body-keeps-param-in-loop-body', 'try_body_breaks_in_arm', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // If `l.after()` raises, the handler's `break` takes the rebinding
  // past the loop: untyped after it.
  expectedCalls(
    'returning-try-body-untyped-after-loop-through-breaking-handler',
    'try_body_returns_handler_breaks',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // The handler's `continue` runs the loop again with the rebinding:
  // untyped at the top of the body and after the loop.
  expectedCalls(
    'returning-try-body-untyped-in-loop-through-continuing-handler',
    'try_body_returns_handler_continues',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // The body's `break` and the handler's `continue` both carry the
  // rebinding on: untyped at the top of the body and after the loop.
  expectedCalls(
    'breaking-try-body-untyped-in-loop-through-continuing-handler',
    'try_body_breaks_handler_continues',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // A `break` inside the handler, not at its end, still carries the
  // rebinding past the loop: untyped after it.
  expectedCalls(
    'returning-try-body-untyped-after-loop-through-nested-handler-break',
    'try_body_returns_handler_breaks_inside',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // A `continue` inside the handler runs the loop again with the
  // rebinding: untyped at the top of the body and after the loop.
  expectedCalls(
    'returning-try-body-untyped-in-loop-through-nested-handler-continue',
    'try_body_returns_handler_continues_inside',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // A `break` in the `finally` cancels the `return`: untyped after the loop.
  expectedCalls(
    'returning-try-body-untyped-after-loop-through-finally-break',
    'try_body_returns_finally_breaks',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // A handler's `break` takes the rebinding out of the loop, never round
  // it again: the parameter's type holds later in the loop body.
  expectedCalls('handler-break-keeps-param-in-loop-body', 'try_arm_returns_handler_may_break', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.after'),
    pyM('Address.save'),
  ]),
  // So does a `break` in the `finally`.
  expectedCalls('finally-break-keeps-param-in-loop-body', 'try_arm_returns_finally_may_break', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.after'),
    pyM('Address.save'),
  ]),
  // An empty iterable leaves the parameter, any other the last user:
  // untyped after the loop. (A guard such as `if not users:` would pin
  // the parameter there; that path-sensitive narrowing is not modelled.)
  expectedCalls('loop-target-untyped-after-zero-trip-loop', 'loop_zero_trip', [
    pyM('PUser.before'),
  ]),
  expectedCalls('for-body-rebinding-untyped-after-loop', 'loop_body_rebind', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  expectedCalls('while-body-rebinding-untyped-after-loop', 'while_body_rebind', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  // Every iteration returns: past the loop, it ran zero times.
  expectedCalls('returning-loop-body-keeps-param-after-loop', 'loop_body_returns', [
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  // The `break` skips the rest of the body and lands after the loop.
  expectedCalls('breaking-arm-keeps-param-in-loop-body', 'loop_arm_breaks', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // Same text `u`, different values: `u` is rebound in the arms.
  expectedCalls('branch-join-same-alias-text-rebound-untyped', 'join_alias_differs', [
    `Class:${PY_FILE}:Address`,
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('branch-join-same-alias-not-rebound', 'join_alias_same', [pyM('PUser.save')]),
  // A returning arm never reaches the join: only the parameter does.
  expectedCalls('returning-arm-keeps-param-after-join', 'arm_returns', [
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  // Only the arms that reach the join must rebind it.
  expectedCalls('returning-else-join-keeps-other-arm-type', 'arm_else_returns', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls('raising-handler-keeps-param-after-try', 'except_arm_raises', [
    pyM('Address.before'),
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // The `finally` runs after the handler's `return` and reads neither
  // type; the `return` still leaves, so past the `try` the parameter.
  expectedCalls('returning-handler-finally-keeps-param-after-try', 'except_arm_returns_finally', [
    pyM('Address.before'),
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // The handler's `break` passes the `finally` (neither type) and leaves
  // the loop: the rest of the body and later iterations keep the parameter.
  expectedCalls('breaking-handler-finally-keeps-param-in-loop', 'except_arm_breaks_finally', [
    pyM('Address.after'),
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // A `raise` in an `except*` handler runs the later handlers and the
  // `finally` (neither type), then leaves: the parameter past the `try`.
  expectedCalls(
    'raising-except-group-handler-finally-keeps-param-after-try',
    'except_group_arm_raises_finally',
    [pyM('Address.before'), pyM('Address.save'), `Class:${PY_FILE}:PUser`],
  ),
  expectedCalls('returning-loop-target-keeps-param-after-loop', 'loop_target_returns', [
    pyM('Address.save'),
    pyM('PUser.before'),
  ]),
  // The `finally` rebinding, not the try body's, reaches past the `try`.
  expectedCalls('finally-rebinding-decides-after-try', 'try_body_finally_rebinds', [
    `Class:${PY_FILE}:Address`,
    pyM('Address.save'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // A completed body may end with either rebinding: neither types the `else` or later.
  expectedCalls('try-body-later-arm-rebinding-untyped-after-body', 'try_body_later_arm', [
    `Class:${PY_FILE}:Address`,
    `Class:${PY_FILE}:PUser`,
  ]),
  // A later iteration runs the rest of the body after the `continue`.
  expectedCalls('continuing-arm-untyped-in-rest-of-loop-body', 'loop_arm_continues', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('continuing-arm-untyped-in-rest-of-while-body', 'while_arm_continues', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('nested-continuing-arm-untyped-after-each-join', 'loop_nested_arm_continues', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // A later iteration reaches `l.before()` too with PUser.
  expectedCalls('continuing-else-arm-untyped-after-join', 'loop_else_arm_continues', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('continuing-arm-in-try-untyped-in-rest-of-body', 'loop_try_arm_continues', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // A `break` skips the `else`: past the loop, either value.
  expectedCalls('for-else-rebinding-untyped-after-breaking-loop', 'for_else_after_break', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  expectedCalls('while-else-rebinding-untyped-after-breaking-loop', 'while_else_after_break', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // No `break`: the `else` runs whenever the loop ends.
  expectedCalls('for-else-rebinding-typed-after-loop-without-break', 'for_else_no_break', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // The inner loop's `break` leaves only the inner loop.
  expectedCalls('for-else-rebinding-typed-after-inner-break', 'for_else_inner_break', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  // `suppress` can swallow an exception raised before the rebinding.
  expectedCalls('suppress-body-rebinding-untyped-after-with', 'with_suppress_body', [
    `Function:${PY_FILE}:risky`,
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.before'),
  ]),
  // If `l.after()` raises, the exception passes the `finally` and
  // `suppress` swallows it: untyped after the `with`.
  expectedCalls(
    'returning-try-finally-body-untyped-after-suppress',
    'try_finally_returns_in_suppress',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.after')],
  ),
  // So does one raised before the `return` in the `with` body itself.
  expectedCalls('returning-suppress-body-untyped-after-with', 'suppress_body_returns', [
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.after'),
  ]),
  // The next iteration starts with the rebinding's value.
  expectedCalls('loop-body-rebinding-untyped-before-it-in-next-iteration', 'loop_back_edge', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('while-body-rebinding-untyped-in-condition', 'while_condition_back_edge', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // An earlier rebinding in the same iteration still owns the name.
  expectedCalls('loop-back-edge-keeps-earlier-rebinding', 'loop_back_edge_earlier', [
    `Class:${PY_FILE}:Address`,
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
  ]),
  // The loop target rebinds the name at every iteration's start.
  expectedCalls('loop-back-edge-keeps-loop-target', 'loop_back_edge_target', [
    `Class:${PY_FILE}:Address`,
    pyM('PUser.before'),
  ]),
  // The returning arm never reaches the next iteration.
  expectedCalls('returning-arm-keeps-param-in-next-iteration', 'loop_back_edge_returns', [
    pyM('Address.before'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.after'),
  ]),
  // After the join the parameter's name stays local: untyped, never the
  // module-level `gx`.
  expectedCalls('untyped-join-owns-name-over-module-global', 'untyped_owner', [
    `Class:${PY_FILE}:PUser`,
  ]),
  expectedCalls('untyped-loop-owns-name-over-module-global', 'untyped_loop_owner', []),
  // Manager.suppress returns PUser, whose __exit__ propagates exceptions.
  expectedCalls('method-named-suppress-keeps-rebinding-after-with', 'with_method_suppress', [
    pyM('Manager.suppress'),
    `Class:${PY_FILE}:PUser`,
    pyM('PUser.save'),
  ]),
  expectedCalls(
    'contextlib-alias-suppress-body-rebinding-untyped-after-with',
    'with_module_alias_suppress',
    [`Class:${PY_FILE}:PUser`],
  ),
  expectedCalls('aliased-suppress-body-rebinding-untyped-after-with', 'with_aliased_suppress', [
    `Class:${PY_FILE}:PUser`,
  ]),
  // The loop target replaces the import. The only store constructs PUser
  // with its default initializer and completes as soon as the suite runs.
  expectedCalls(
    'loop-target-named-suppress-keeps-rebinding-after-with',
    'with_loop_target_suppress',
    [`Class:${PY_FILE}:PUser`, pyM('PUser.save')],
  ),
];

describe('Python parameter shadowing (#4483)', () => {
  const result = useDirectoryFixture('lang-resolution/python-parameter-shadowing');

  for (const row of rows) {
    const label = row.status === 'resolves' ? row.name : row.name + ' (' + row.reason + ')';
    it(label, () => {
      assert.ok(result().graph.getNode(row.callerId), row.callerId);
      const targets = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.rel.sourceId === row.callerId)
        .map((edge) => edge.rel.targetId);
      assert.deepEqual(ordered(new Set(targets)), ordered(row.targets));
    });
  }
});
