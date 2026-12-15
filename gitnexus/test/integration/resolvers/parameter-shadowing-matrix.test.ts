/**
 * Cross-language matrix for #4483: a local or loop variable that reuses a
 * parameter's name must not keep the parameter's type.
 *
 * Every fixture declares two classes with the SAME method names (`before`,
 * `after`, `save`), so only the receiver's type can pick the target — a
 * name-only fallback cannot make a row pass. Each row names one caller and the
 * exact set of CALLS targets it emits.
 *
 * Kotlin limits a block local to the end of its block. PHP variables are
 * function-scoped. A branch or a loop can leave the previous receiver in
 * place, so both the body and the join need independent assertions.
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

const CASES: readonly LanguageCase[] = [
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
        // The empty try cannot enter its handler.
        name: 'control-catch',
        callerId: `Function:${PHP_FILE}:controlCatch`,
        targets: [],
        status: 'resolves',
      },
      {
        // If after() throws an HErr, its catch variable replaces the parameter.
        name: 'catch-rebinding',
        callerId: `Function:${PHP_FILE}:catchRebind`,
        targets: [phpM('Address.after'), phpM('Address.before'), phpM('HErr.save')],
        status: 'resolves',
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
        callerId: `Function:${KT_FILE}:control#1~Address`,
        targets: [ktM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'annotated-local',
        callerId: `Function:${KT_FILE}:annotatedLocal#1~Address`,
        targets: [ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        name: 'inferred-local',
        callerId: `Function:${KT_FILE}:inferredLocal#1~Address`,
        targets: [ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // The inner block's local is confined to the block (@type-binding.extent).
        name: 'partial-inner-block',
        callerId: `Function:${KT_FILE}:partial#2~Address,Boolean`,
        targets: [ktM('Address.after'), ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // A `do` body's own local is in scope in the trailing `while` condition.
        name: 'do-while-condition-sees-body-local',
        callerId: `Function:${KT_FILE}:doWhileLocal#0`,
        targets: [ktM('KUserLoop.body'), ktM('KUserLoop.check')],
        status: 'resolves',
      },
      {
        // ...but not after the loop, where the parameter owns the name again.
        name: 'do-while-condition-shadows-param',
        callerId: `Function:${KT_FILE}:doWhileShadow#1~KAddressLoop`,
        targets: [ktM('KAddressLoop.after'), ktM('KUserLoop.body'), ktM('KUserLoop.check')],
        status: 'resolves',
      },
      {
        // A local of a block nested in the `do` body ends with that block.
        name: 'do-while-nested-block-local-stays-in-block',
        callerId: `Function:${KT_FILE}:doWhileNested#2~KAddressLoop,Boolean`,
        targets: [ktM('KAddressLoop.check'), ktM('KUserLoop.body')],
        status: 'resolves',
      },
      {
        // An alias reads the declaration in effect where it is written: the
        // block's local inside the block, the parameter after it.
        name: 'alias-after-block-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterBlock#2~Address,Boolean`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias of a parameter takes the parameter's type.
        name: 'alias-control',
        callerId: `Function:${KT_FILE}:aliasControl#1~Address`,
        targets: [ktM('Address.after')],
        status: 'resolves',
      },
      {
        // A lambda's local is not in effect after it.
        name: 'alias-after-lambda-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterLambda#1~Address`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias reads the loop variable, as a direct `l.after()` does.
        name: 'alias-of-loop-variable',
        callerId: `Function:${KT_FILE}:aliasLoopVariable#1~List`,
        targets: [ktM('KUser.after')],
        status: 'resolves',
      },
      {
        name: 'alias-of-lambda-parameter',
        callerId: `Function:${KT_FILE}:aliasLambdaParameter#1~List`,
        targets: [ktM('KUser.after')],
        status: 'resolves',
      },
      {
        // The inner local has no known type, but it still hides the outer one.
        name: 'alias-of-untyped-local',
        callerId: `Function:${KT_FILE}:aliasUntypedLocal#1~Boolean`,
        targets: [],
        status: 'resolves',
      },
      {
        // `Exception` has no `after`: the catch parameter hides the outer local.
        name: 'alias-of-catch-parameter',
        callerId: `Function:${KT_FILE}:aliasCatchParameter#0`,
        targets: [],
        status: 'resolves',
      },
      {
        name: 'catch-parameter-hides-local',
        callerId: `Function:${KT_FILE}:catchParameterHidesLocal#0`,
        targets: [],
        status: 'resolves',
      },
      {
        // The catch parameter types its block only; the parameter owns `l` after it.
        name: 'catch-parameter-shadows-param-in-block',
        callerId: `Function:${KT_FILE}:catchParameterTyped#1~Address`,
        targets: [ktM('Address.save'), ktM('KErr.after')],
        status: 'resolves',
      },
      {
        // After the loop the outer local is in effect again for an alias.
        name: 'alias-after-loop-reads-local',
        callerId: `Function:${KT_FILE}:aliasAfterLoopReadsLocal#1~List`,
        targets: [ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
    ],
  },
];

describe('parameter-name shadowing across languages (#4483)', () => {
  const results = new Map<string, PipelineResult>();

  const skipped = (testCase: LanguageCase): boolean =>
    testCase.language === SupportedLanguages.Kotlin &&
    optionalGrammarGate(SupportedLanguages.Kotlin).skip;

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
        const result = results.get(testCase.language);
        expect(result).toBeDefined();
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
