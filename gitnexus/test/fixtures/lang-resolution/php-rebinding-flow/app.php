<?php
class A { public string $tag = 'A'; function m() { return 'A'; } }
class B { public string $tag = 'B'; function m() { return 'B'; } }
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
function opaqueFactory() { $name = ['B'][0]; return new $name(); }
function unreadable(A $p) { $p = opaqueFactory(); return $p->m(); }

foreach (['destructure', 'localFactory', 'escapedFactory', 'importGlobal', 'variableWrite', 'aliasWrite', 'detachedAlias', 'refClosure', 'valueClosure', 'mixedRefClosure', 'unsetCapture', 'nestedInvoke', 'reusedClosure', 'resetClosure', 'unreadable'] as $probe) {
    echo $probe, ' ', $probe(new A()), PHP_EOL;
}
foreach (['detachedCapture', 'conditionalReset'] as $probe) {
    echo $probe, ' ', $probe(new A(), false), '/', $probe(new A(), true), PHP_EOL;
}
echo 'unknownVariable ', unknownVariable(new A(), 'p'), '/', unknownVariable(new A(), 'x'), PHP_EOL;
echo 'factory ', factory(new A(), fn() => new A()), PHP_EOL;
echo 'mixedFactory ', mixedFactory(new A(), fn() => new A()), '/', mixedFactory(new A(), fn() => new B()), PHP_EOL;
try { deleteLocal(new A()); } catch (Error $error) { echo 'deleteLocal ', $error->getMessage(), PHP_EOL; }

$cell = new A();
$escaped = escapedClosure($cell);
echo 'escapedClosure ', $escaped(), '/';
$cell = new B();
echo $escaped(), PHP_EOL;
echo 'changingGlobal ', changingGlobal(new A()), '/';
$shared = new B();
echo changingGlobal(new A()), PHP_EOL;
