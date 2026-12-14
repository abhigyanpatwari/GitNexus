<?php
class A { public string $tag = 'A'; function m() { return 'A'; } }
class B { public string $tag = 'B'; function m() { return 'B'; } }
class E extends Exception { function m() { return 'E'; } }
class F extends Exception { function m() { return 'F'; } }
function skippedAnd(A $p) { false && ($p = new B()); return $p->m(); }
function skippedUnary(A $p) { !true && ($p = new B()); return $p->m(); }
function skippedArray(A $p) { [] ?? ($p = new B()); return $p->m(); }
function takenEmptyArray(A $p) { [] || ($p = new B()); return $p->m(); }
function takenAnd(A $p) { true && ($p = new B()); return $p->m(); }
function skippedOr(A $p) { true or ($p = new B()); return $p->m(); }
function takenOr(A $p) { false or ($p = new B()); return $p->m(); }
function skippedTernary(A $p) { false ? $p = new B() : null; return $p->m(); }
function takenTernary(A $p) { false ? null : $p = new B(); return $p->m(); }
function skippedMatch(A $p) { match (2) { 1 => $p = new B(), default => 0 }; return $p->m(); }
function takenMatch(A $p) { match (2) { 1 => 0, default => $p = new B() }; return $p->m(); }
function sameMatch(A $p, bool $flag) { match ($flag) { true => $p = new B(), false => $p = new B() }; return $p->m(); }
function skippedCoalesce(A $p) { $zero = 0; $zero ?? ($p = new B()); return $p->m(); }
function takenCoalesce(A $p) { null ?? ($p = new B()); return $p->m(); }
function skippedCoalesceAssign(A $p) { $p ??= new B(); return $p->m(); }
function takenCoalesceAssign(?A $p) { $p = null; $p ??= new B(); return $p->m(); }
function objectGuard(A $p, SimpleXMLElement $flag) { $flag && ($p = new B()); return $p->m(); }
function mixedAnd(A $p, bool $flag) { $flag && ($p = new B()); return $p->m(); }
function mixedTernary(A $p, bool $flag) { $flag ? $p = new B() : 0; return $p->m(); }
function mixedMatch(A $p, bool $flag) { match ($flag) { true => $p = new B(), false => 0 }; return $p->m(); }
function mixedCoalesce(A $p, ?int $v) { $v ?? ($p = new B()); return $p->m(); }
function writeField(A $p) { false && ($p = new B()); $p->tag = 'set'; return $p::class . '/' . get_object_vars($p)['tag']; }
function destructure(A $p) { $p = new B(); [$p] = [new A()]; return $p->m(); }
$p = new A();
function importGlobal(A $p) { $p = new B(); global $p; return $p->m(); }
$shared = new A();
function changingGlobal(A $shared) { $shared = new B(); global $shared; return $shared->m(); }
function variableWrite(A $p) { $key = 'p'; $p = new B(); $$key = new A(); return $p->m(); }
function unknownVariable(A $p, string $key) { $p = new B(); $$key = new A(); return $p->m(); }
function deleteLocal(A $p) { $p = new B(); unset($p); return @$p->m(); }
function factory(A $p, Closure $make) { $p = new B(); $p = $make(); return $p->m(); }
function localFactory(A $p) { $make = fn() => new A(); $p = new B(); $p = $make(); return $p->m(); }
function replaceFactory(Closure &$make) { $make = fn() => new B(); }
function escapedFactory(A $p) { $make = fn() => new A(); replaceFactory($make); $p = $make(); return $p->m(); }
function escapedClosure(A &$p) { $f = function () use (&$p) { return $p->m(); }; return $f; }
function mixedFactory(A $p, Closure $make) { $p = new B(); $p = $make(); return $p->m(); }
function aliasWrite(A $p) { $q =& $p; $p = new B(); $q = new A(); return $p->m(); }
function detachedAlias(A $p) { $q =& $p; $p = new B(); unset($q); $q = new A(); return $p->m(); }
function refClosure(A $p) { $p = new B(); $f = function () use (&$p) { return $p->m(); }; $p = new A(); return $f(); }
function valueClosure(A $p) { $p = new B(); $f = function () use ($p) { return $p->m(); }; $p = new A(); return $f(); }
function mixedRefClosure(A $p) { $f = function () use (&$p) { return $p->m(); }; $a = $f(); $p = new B(); return $a . $f(); }
function resetClosure(A $p) { $p = new B(); $f = function () use (&$p) { $p = new A(); }; $f(); return $p->m(); }
function detachedCapture(A $p, bool $flag) { $q =& $p; $f = function () use (&$p) { return $p->m(); }; unset($p); $p = new B(); if ($flag) { $q = new B(); } return $f(); }
function nestedInvoke(A $p) { $f = function () use (&$p) { return $p->m(); }; $a = $f(); $p = new B(); $g = fn() => $f(); return $a . $g(); }
function unsetCapture(A $p) { $p = new B(); $f = function () use (&$p) { unset($p); $p = new A(); }; $f(); return $p->m(); }
function conditionalReset(A $p, bool $flag) { $p = new B(); $f = function () use (&$p, $flag) { if ($flag) { $p = new A(); } }; $f(); return $p->m(); }
function reusedClosure(A $p) {
    $f = function () use (&$p) { return $p->m(); };
    $a = $f();
    $p = new B();
    $f = function () use (&$p) { return $p->m(); };
    return $a . $f();
}
function jump(A $p) { goto done; $p = new B(); done: return $p->m(); }
function mixedJump(A $p, bool $flag) { if ($flag) { goto done; } $p = new B(); done: return $p->m(); }
function sameJump(A $p, bool $flag) { if ($flag) { goto done; } $p = new A(); done: return $p->m(); }
function sameJoin(A $p, bool $flag) { if ($flag) { $p = new A(); } return $p->m(); }
function sameJoinTwice(A $p, bool $flag) { if ($flag) { $p = new A(); } if (!$flag) { $p = new A(); } return $p->m(); }
function conditionalExit(A $p, bool $flag) {
    if ($flag) { $p = new B(); if ($flag) { return $p->m(); } }
    return $p->m();
}
function caught(A $p) { try { throw new E(); } catch (E $p) { return $p->m(); } }
function unionCatch(A $p, bool $flag) { try { throw $flag ? new E() : new F(); } catch (E|F $p) { return $p->m(); } }
function opaqueFactory() { $name = ['B'][0]; return new $name(); }
function unreadable(A $p) { $p = opaqueFactory(); return $p->m(); }
$_SESSION = new A();
function superglobalFunction() { return $_SESSION->m(); }
function superglobalClosure() { $f = function () { return $_SESSION->m(); }; return $f(); }

foreach (['skippedAnd', 'skippedUnary', 'skippedArray', 'takenEmptyArray', 'takenAnd', 'skippedOr', 'takenOr', 'skippedTernary', 'takenTernary', 'skippedMatch', 'takenMatch', 'skippedCoalesce', 'takenCoalesce', 'skippedCoalesceAssign', 'takenCoalesceAssign', 'writeField', 'destructure', 'localFactory', 'escapedFactory', 'importGlobal', 'variableWrite', 'aliasWrite', 'detachedAlias', 'refClosure', 'valueClosure', 'mixedRefClosure', 'unsetCapture', 'nestedInvoke', 'reusedClosure', 'resetClosure', 'jump', 'caught', 'unreadable', 'superglobalFunction', 'superglobalClosure'] as $probe) {
    echo $probe, ' ', $probe(new A()), PHP_EOL;
}
foreach (['mixedAnd', 'mixedTernary', 'mixedMatch', 'mixedJump', 'sameJump', 'unionCatch', 'detachedCapture', 'conditionalReset', 'sameMatch', 'sameJoin', 'sameJoinTwice', 'conditionalExit'] as $probe) {
    echo $probe, ' ', $probe(new A(), false), '/', $probe(new A(), true), PHP_EOL;
}
echo 'mixedCoalesce ', mixedCoalesce(new A(), 0), '/', mixedCoalesce(new A(), null), PHP_EOL;
echo 'unknownVariable ', unknownVariable(new A(), 'p'), '/', unknownVariable(new A(), 'x'), PHP_EOL;
echo 'factory ', factory(new A(), fn() => new A()), PHP_EOL;
echo 'mixedFactory ', mixedFactory(new A(), fn() => new A()), '/', mixedFactory(new A(), fn() => new B()), PHP_EOL;
try { deleteLocal(new A()); } catch (Error $error) { echo 'deleteLocal ', $error->getMessage(), PHP_EOL; }

$cell = new A();
$escaped = escapedClosure($cell);
echo 'escapedClosure ', $escaped(), '/';
$cell = new B();
echo $escaped(), PHP_EOL;
echo 'objectGuard ', objectGuard(new A(), new SimpleXMLElement('<root/>')), '/', objectGuard(new A(), new SimpleXMLElement('<root><item/></root>')), PHP_EOL;
echo 'changingGlobal ', changingGlobal(new A()), '/';
$shared = new B();
echo changingGlobal(new A()), PHP_EOL;
