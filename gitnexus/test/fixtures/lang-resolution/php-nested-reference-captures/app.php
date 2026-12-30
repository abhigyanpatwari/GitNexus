<?php
class A { function m() { return 'A'; } }
class B { function m() { return 'B'; } }
function directNested(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { return $p->m(); };
        return $inner();
    };
    return $outer();
}
function changeBeforeOuter(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { return $p->m(); };
        return $inner();
    };
    $p = new B();
    return $outer();
}
function changeInsideOuter(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { return $p->m(); };
        $p = new B();
        return $inner();
    };
    return $outer();
}
function copiedOuter(A $p) {
    $outer = function () use ($p) {
        $inner = function () use (&$p) { return $p->m(); };
        return $inner();
    };
    $p = new B();
    return $outer();
}
function copiedInner(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use ($p) { return $p->m(); };
        $p = new B();
        return $inner();
    };
    return $outer();
}
function twoOuterCalls(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { return $p->m(); };
        return $inner();
    };
    $a = $outer();
    $p = new B();
    return $a . $outer();
}
function closedUnused(A $p) {
    $unused = function () use (&$p) { return $p->m(); };
    return 'unused';
}
function unusedAfterChange(A $p) {
    $unused = function () use (&$p) { return $p->m(); };
    $p = new B();
    return 'unused';
}
function escapedInner(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { return $p->m(); };
        return $inner;
    };
    $read = $outer();
    $a = $read();
    $p = new B();
    return $a . $read();
}
function leafWrite(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { $p = new B(); };
        $inner();
    };
    $outer();
    return $p->m();
}
function copiedLeafWrite(A $p) {
    $outer = function () use ($p) {
        $inner = function () use (&$p) { $p = new B(); };
        $inner();
        return $p->m();
    };
    return $outer() . $p->m();
}
function returnedBeforeCall(A $p) {
    $outer = function () use (&$p) {
        $inner = function () use (&$p) { $p = new B(); };
        return $discard = function () {};
        $inner();
    };
    $outer();
    return $p->m();
}
foreach (['directNested','changeBeforeOuter','changeInsideOuter','copiedOuter','copiedInner','twoOuterCalls','closedUnused','unusedAfterChange','escapedInner','leafWrite','copiedLeafWrite','returnedBeforeCall'] as $name) {
    echo $name, ' ', $name(new A()), PHP_EOL;
}
